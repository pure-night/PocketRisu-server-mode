/**
 * The code of API v3 plugins stays on the server: pages load a reference,
 * while disk, backups and exports keep the plugin exactly as it was.
 */
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import Database from 'better-sqlite3'
import path from 'node:path'
import { createHash } from 'node:crypto'
import { spawnServer, type ServerHandle } from './helpers/spawnServer.js'
import { createClient, type RisuClient } from './helpers/client.js'
import { encodeBackup } from './helpers/encode.js'
import { decodeBackup } from './helpers/decode.js'
import { decodeRisuDat } from './helpers/normalize.js'

const utils = require('../../server/node/utils.cjs') as any
const DB_KEY_HEX = Buffer.from('database/database.bin').toString('hex')
const V3_CODE = `//@name three\n//@api 3.0\nRisuai.log("한글 😀")\n`
const V2_CODE = `//@name two\n//@api 2.1\nconsole.log(2)\n`
const sha = (code: string) => createHash('sha256').update(code, 'utf-8').digest('hex')

const plugin = (name: string, version: unknown, script: string) => ({
  name, displayName: name, script, arguments: { key: 'string' }, realArg: { key: 'mine' }, version, customLink: [], argMeta: {}, enabled: true,
})
const original = [plugin('three', '3.0', V3_CODE), plugin('two', '2.1', V2_CODE)]

let srv: ServerHandle
let client: RisuClient

beforeAll(async () => {
  srv = await spawnServer()
  client = await createClient(srv.port, srv.password)
  const db = { apiType: 'openai', characters: [], modules: [], personas: [], plugins: original }
  const seed = encodeBackup([{ name: 'database.risudat', data: Buffer.from(utils.encodeRisuSaveLegacy(db)) }])
  expect((await client.importBackup(seed)).ok).toBe(true)
})
afterAll(async () => { await srv?.cleanup() })

async function readDb() {
  const res = await client.fetch('/api/read', { headers: { 'file-path': DB_KEY_HEX } })
  expect(res.status).toBe(200)
  return utils.normalizeJSON(await utils.decodeRisuSave(Buffer.from(await res.arrayBuffer()))) as any
}
async function patch(ops: unknown[]) {
  return client.fetch('/api/patch', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'file-path': DB_KEY_HEX },
    body: JSON.stringify({ patch: ops, expectedHash: utils.calculateHash(await readDb()).toString(16) }),
  })
}
const write = (db: unknown) => client.fetch('/api/write', {
  method: 'POST', headers: { 'content-type': 'application/octet-stream', 'file-path': DB_KEY_HEX },
  body: Buffer.from(utils.encodeRisuSaveLegacy(db)),
})
const upload = (code: string) => client.fetch('/api/plugin-code', {
  method: 'POST', headers: { 'content-type': 'application/octet-stream' }, body: Buffer.from(code, 'utf-8'),
})
const code = async (hash: string) => { const res = await client.fetch(`/api/plugin-code/${hash}`); return res.status === 200 ? res.text() : res.status }

async function diskPlugins() {
  expect((await client.fetch('/api/db/flush', { method: 'POST' })).status).toBeLessThan(500)
  const entries = decodeBackup(await client.exportBackup())
  return (decodeRisuDat(entries.find((e) => e.name.startsWith('database'))!.data) as any).plugins
}

describe('plugin code kept by the server', () => {
  test('pages get a reference for v3 plugins and the code of the others', async () => {
    const [three, two] = (await readDb()).plugins
    expect(three).not.toHaveProperty('script')
    expect(three.scriptRef).toEqual({ sha256: sha(V3_CODE), length: V3_CODE.length })
    expect(three.realArg).toEqual({ key: 'mine' })
    expect(two).toEqual(original[1])
    expect(await code(three.scriptRef.sha256)).toBe(V3_CODE)
  })

  test('the code needs a login and an exact name', async () => {
    const res = await fetch(`http://127.0.0.1:${srv.port}/api/plugin-code/${sha(V3_CODE)}`)
    expect(res.status).toBeGreaterThanOrEqual(400)
    expect(await res.text()).not.toContain('Risuai.log')
    expect(await code('0'.repeat(64))).toBe(404)
    expect(await code('..%2Fdatabase%2Fdatabase.bin')).toBe(404)
  })

  test('a changed setting leaves the exported plugin complete', async () => {
    expect((await patch([{ op: 'replace', path: '/plugins/0/realArg/key', value: 'changed' }])).status).toBe(200)
    expect(await diskPlugins()).toEqual([{ ...original[0], realArg: { key: 'changed' } }, original[1]])
  })

  test('an update by reference and one with inline code both reach the disk', async () => {
    const v2 = V3_CODE + '// v2'
    const ref = await (await upload(v2)).json() as any
    expect(ref).toEqual({ sha256: sha(v2), length: v2.length })
    expect((await patch([{ op: 'replace', path: '/plugins/0/scriptRef', value: ref }])).status).toBe(200)
    expect((await diskPlugins())[0].script).toBe(v2)

    const v3 = V3_CODE + '// v3'
    const { scriptRef, ...entry } = (await readDb()).plugins[0]
    expect((await patch([{ op: 'replace', path: '/plugins/0', value: { ...entry, script: v3 } }])).status).toBe(200)
    expect((await diskPlugins())[0].script).toBe(v3)
  })

  test('refuses a save that would leave a plugin without code', async () => {
    const before = await diskPlugins()
    const db = await readDb()
    const index = db.plugins.findIndex((p: any) => p.name === 'two')
    const attempts = [
      () => patch([{ op: 'remove', path: `/plugins/${index}/script` }]),
      () => patch([{ op: 'replace', path: `/plugins/${index}/script`, value: '' }]),
      () => patch([{ op: 'add', path: `/plugins/${index}`, value: { name: 'new', version: '3.0', scriptRef: { sha256: 'f'.repeat(64), length: 3 } } }]),
      () => write({ ...db, plugins: db.plugins.map(({ script, scriptRef, ...rest }: any) => rest) }),
      () => write({ ...db, plugins: [{ ...db.plugins[0], script: undefined, scriptRef: { sha256: 'e'.repeat(64), length: 1 } }] }),
    ]
    for (const attempt of attempts) {
      const res = await attempt()
      expect(res.status).toBe(409)
      expect((await res.json() as any).code).toBe('PLUGIN_CODE_MISSING')
    }
    expect(await diskPlugins()).toEqual(before)
  })

  test('a full write from a page works with references and with inline code', async () => {
    const before = await diskPlugins()
    const db = await readDb()
    expect((await write(db)).status).toBe(200)
    expect(await diskPlugins()).toEqual(before)
    expect((await write({ ...db, plugins: before })).status).toBe(200)
    expect(await diskPlugins()).toEqual(before)
    expect((await readDb()).plugins.filter((p: any) => p.version === '3.0').every((p: any) => p.scriptRef && !p.script)).toBe(true)
  })

  test('reordering and removing plugins keeps each its own code', async () => {
    const other = V3_CODE.replace('three', 'other')
    const ref = await (await upload(other)).json()
    const { script, scriptRef, ...entry } = (await readDb()).plugins[0]
    expect((await patch([{ op: 'add', path: '/plugins/-', value: { ...entry, name: 'other', scriptRef: ref } }])).status).toBe(200)
    const db = await readDb()
    expect((await patch([{ op: 'replace', path: '/plugins', value: [...db.plugins].reverse() }])).status).toBe(200)
    const disk = await diskPlugins()
    expect(disk.map((p: any) => p.name)).toEqual(['other', 'two', 'three'])
    expect(disk[0].script).toBe(other)
    expect((await patch([{ op: 'remove', path: '/plugins/0' }])).status).toBe(200)
    expect((await diskPlugins()).map((p: any) => p.name)).toEqual(['two', 'three'])
  })

  test('a backup restored over it brings its own code back', async () => {
    const backup = await client.exportBackup()
    const wanted = await diskPlugins()
    const index = (await readDb()).plugins.findIndex((p: any) => p.name === 'three')
    expect((await patch([{ op: 'remove', path: `/plugins/${index}` }])).status).toBe(200)
    // Even with every code row gone, the backup is enough.
    const db = new Database(path.join(srv.cwd, 'save', 'risuai.db'))
    db.prepare("DELETE FROM kv WHERE key LIKE 'plugin-code/%'").run()
    db.close()
    expect((await client.importBackup(backup)).ok).toBe(true)
    client = await createClient(srv.port, srv.password)
    expect(await diskPlugins()).toEqual(wanted)
    const three = (await readDb()).plugins.find((p: any) => p.name === 'three')
    expect(await code(three.scriptRef.sha256)).toBe(wanted.find((p: any) => p.name === 'three').script)
  })
})
