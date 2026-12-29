import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { Packr, unpack } from 'msgpackr'
import { assembleDatabase } from '../../src/ts/storage/dbCopy'

const packr = new Packr({ useRecords: false })
const magicHeader = new Uint8Array([0, 82, 73, 83, 85, 83, 65, 86, 69, 0, 7])

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_PATH = path.join(HERE, 'server.cjs')

let tmpDir: string
let port: number
let base: string
let child: ChildProcessWithoutNullStreams
let token: string
let stdout = ''
let stderr = ''

function encodeRisuSaveLegacy(data: Record<string, unknown>) {
    const encoded = packr.encode(data)
    const result = new Uint8Array(encoded.length + magicHeader.length)
    result.set(magicHeader, 0)
    result.set(encoded, magicHeader.length)
    return result
}

function hexKey(key: string) {
    return Buffer.from(key, 'utf-8').toString('hex')
}

function jwt(secret: string) {
    const now = Math.floor(Date.now() / 1000)
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
    const payload = Buffer.from(JSON.stringify({ iat: now, exp: now + 300 })).toString('base64url')
    const sig = crypto.createHmac('sha256', secret)
        .update(`${header}.${payload}`)
        .digest('base64url')
    return `${header}.${payload}.${sig}`
}

function reservePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = net.createServer()
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
            const nextPort = (server.address() as net.AddressInfo).port
            server.close(() => resolve(nextPort))
        })
    })
}

async function waitForServer() {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
        if (child.exitCode !== null) {
            throw new Error(`server exited early\nstdout:\n${stdout}\nstderr:\n${stderr}`)
        }
        try {
            const res = await fetch(`${base}/api/test_auth`)
            if (res.ok) return
        } catch {
            // not listening yet
        }
        await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`server did not start\nstdout:\n${stdout}\nstderr:\n${stderr}`)
}

async function startServer() {
    port = await reservePort()
    base = `http://127.0.0.1:${port}`
    stdout = ''
    stderr = ''
    child = spawn(process.execPath, [SERVER_PATH], {
        cwd: tmpDir,
        env: {
            ...process.env,
            PORT: String(port),
            RISU_TUNNEL_DISABLED: 'true',
            RISU_UPDATE_CHECK: 'false',
            POCKETRISU_BACKUP_INTERVAL_MS: String(60 * 60 * 1000),
        },
    })
    child.stdout.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    await waitForServer()
    const secret = fs.readFileSync(path.join(tmpDir, 'save', '__jwt_secret'), 'utf-8').trim()
    token = jwt(secret)
}

async function stopServer() {
    if (!child || child.exitCode !== null) return
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    child.kill('SIGTERM')
    await Promise.race([
        exited,
        new Promise<void>((resolve) => setTimeout(resolve, 3000)),
    ])
    if (child.exitCode === null) child.kill('SIGKILL')
}

const headers = (extra: Record<string, string> = {}) => ({ 'risu-auth': token, 'x-session-id': 'db-sync-test', 'file-path': hexKey('database/database.bin'), ...extra })

async function write(db: Record<string, unknown>) {
    const res = await fetch(`${base}/api/write`, {
        method: 'POST',
        headers: headers({ 'content-type': 'application/octet-stream' }),
        body: encodeRisuSaveLegacy(db) as any,
    })
    expect(res.status).toBe(200)
}

async function read() {
    const res = await fetch(`${base}/api/read`, { headers: headers() })
    return { etag: res.headers.get('x-db-etag'), data: Buffer.from(await res.arrayBuffer()) }
}

const sync = (body?: Uint8Array, extra: Record<string, string> = {}) => fetch(`${base}/api/db/sync`, {
    method: 'POST',
    headers: headers({ 'content-type': 'application/octet-stream', ...extra }),
    body: (body ?? new Uint8Array()) as any,
})

const database = (note: string) => ({
    note,
    plugins: Array.from({ length: 30 }, (_, i) => ({ name: `plugin ${i}`, script: Array.from({ length: 400 }, (_, line) => crypto.createHash('sha512').update(`${i}/${line}`).digest('hex')).join('\n') })),
    characters: [{ chaId: 'c1', name: 'one', type: 'character', image: '', chatPage: 0, chats: [{ id: 'chat-1', name: 'chat', localLore: [], note: '', message: [{ role: 'user', data: 'secret chat text' }] }] }],
})

describe('POST /api/db/sync', () => {
    beforeAll(async () => {
        tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'db-sync-test-'))
        await startServer()
    })
    afterAll(async () => {
        await stopServer()
        fs.rmSync(tmpDir, { recursive: true, force: true })
    })

    it('gives the same database as /api/read, whole first and then only what changed', async () => {
        expect((await sync()).status).toBe(404)
        await write(database('before'))

        const whole = await sync()
        expect(whole.status).toBe(200)
        const wholeBody = new Uint8Array(await whole.arrayBuffer())
        const copy = assembleDatabase(wholeBody, null, null)
        const first = await read()
        expect(Buffer.from(copy.data).equals(first.data)).toBe(true)
        expect(whole.headers.get('x-db-etag')).toBe(first.etag)
        expect(first.data.includes('secret chat text')).toBe(false)

        expect((await sync(copy.hashes, { 'if-none-match': first.etag! })).status).toBe(304)

        await write(database('after the edit'))
        const changed = await sync(copy.hashes, { 'if-none-match': first.etag! })
        expect(changed.status).toBe(200)
        const changedBody = new Uint8Array(await changed.arrayBuffer())
        expect(changedBody.byteLength).toBeLessThan(wholeBody.byteLength / 2)
        const second = await read()
        expect(Buffer.from(assembleDatabase(changedBody, copy, copy.data).data).equals(second.data)).toBe(true)
        expect(changed.headers.get('x-db-etag')).toBe(second.etag)
    })

    it('accepts a dropped field only from an exact removal or a writer with whole records', async () => {
        const { incomplete, projectDatabase } = (await import('./db-parts.cjs')).default as any
        const before = { characters: [], modules: [{ id: 'a', regex: [{ in: 'x' }] }, { id: 'b', regex: [{ in: 'y' }] }] }
        const next = { ...before, modules: [{ id: 'a' }, before.modules[1]] }
        const remove = (path: string) => ({ patch: [{ op: 'remove', path }] })
        expect(incomplete(next, before)).toBe(true)
        expect(incomplete(next, before, remove('/modules/1/regex'))).toBe(true)
        expect(incomplete(next, before, remove('/modules/0/regex'))).toBe(false)
        expect(incomplete(next, before, { wholeRecords: true })).toBe(false)
        const whole = { wholeRecords: true }
        expect(incomplete(projectDatabase(before), before, whole)).toBe(true)
        expect(incomplete({ ...before, modules: undefined }, before, whole)).toBe(true)
        expect(incomplete({ ...before, modules: [{ id: 'a', regex: null }] }, before, whole)).toBe(true)
    })

    it('only projects negotiated sync, resolves exact parts and refuses to persist them', async () => {
        const db = { characters: [{ chaId: 'c1', chats: [], desc: 'text'.repeat(100) }], modules: [{ id: 'm', name: 'M', cjs: 'body' }] }
        await write(db)
        const original = await read()
        const res = await sync(undefined, { 'x-db-parts': '1', 'if-none-match': original.etag! })
        expect(res.status).toBe(200)
        const projected = unpack(assembleDatabase(new Uint8Array(await res.arrayBuffer()), null, null).data.slice(magicHeader.length))
        expect(projected.characters[0].desc.__risuPart).toHaveLength(64)
        const key = projected.modules[0].cjs.__risuPart
        expect(key).toHaveLength(64)
        const part = () => fetch(base + '/api/db/parts', {
            method: 'POST', headers: headers({ 'content-type': 'application/json' }), body: JSON.stringify({ keys: [key] }),
        })
        expect(await (await part()).json()).toEqual({ [key]: 'body' })
        expect((await sync(undefined, { 'if-none-match': 'parts1:' + original.etag })).status).toBe(200)
        const bad = await fetch(base + '/api/write', {
            method: 'POST', headers: headers({ 'content-type': 'application/octet-stream' }), body: encodeRisuSaveLegacy(projected) as any,
        })
        expect(bad.status).toBe(409)
        expect((await bad.json()).code).toBe('INCOMPLETE_DB')
        const name = Buffer.from('database.risudat')
        const bytes = encodeRisuSaveLegacy(projected)
        const header = Buffer.alloc(8 + name.length)
        header.writeUInt32LE(name.length)
        name.copy(header, 4)
        header.writeUInt32LE(bytes.length, 4 + name.length)
        const restore = await fetch(base + '/api/backup/import', {
            method: 'POST', headers: headers({ 'content-type': 'application/x-risu-backup' }),
            body: Buffer.concat([header, bytes]) as any,
        })
        expect(restore.ok).toBe(false)
        expect(await restore.text()).toContain('BACKUP_DATABASE_UNREADABLE')
        expect((await read()).data.equals(original.data)).toBe(true)
        const stripped = { ...db, modules: [{ id: 'm', name: 'M' }] }
        const missing = await fetch(base + '/api/write', {
            method: 'POST', headers: headers({ 'content-type': 'application/octet-stream' }), body: encodeRisuSaveLegacy(stripped) as any,
        })
        expect(missing.status).toBe(409)
        for (const partial of [{ ...db, modules: null }, { ...db, characters: [null] },
            { ...db, modules: [{ ...db.modules[0], cjs: null }] }]) {
            const result = await fetch(base + '/api/write', {
                method: 'POST', headers: headers({ 'content-type': 'application/octet-stream' }),
                body: encodeRisuSaveLegacy(partial) as any,
            })
            expect(result.status).toBe(409)
        }
        const { calculateHash } = (await import('./utils.cjs')).default
        const patch = await fetch(base + '/api/patch', {
            method: 'POST', headers: headers({ 'content-type': 'application/json' }),
            body: JSON.stringify({ expectedHash: calculateHash(unpack(original.data.slice(magicHeader.length))).toString(16),
                patch: [{ op: 'replace', path: '/characters/0', value: projected.characters[0] }] }),
        })
        expect(patch.status).toBe(409)
        expect((await patch.json()).code).toBe('INCOMPLETE_DB')
        expect((await read()).data.equals(original.data)).toBe(true)
        const sendPatch = async (ops: unknown[]) => fetch(base + '/api/patch', {
            method: 'POST', headers: headers({ 'content-type': 'application/json' }),
            body: JSON.stringify({ expectedHash: calculateHash(unpack((await read()).data.slice(magicHeader.length))).toString(16), patch: ops }),
        })
        expect((await sendPatch([{ op: 'replace', path: '/modules/0', value: { id: 'm', name: 'M' } }])).status).toBe(409)
        expect((await sendPatch([{ op: 'remove', path: '/modules/0/cjs' }])).status).toBe(200)
        expect(unpack((await read()).data.slice(magicHeader.length)).modules).toEqual([{ id: 'm', name: 'M' }])
        await write({ ...db, modules: [{ id: 'another', name: 'M2', cjs: 'other body' }, ...db.modules] })
        expect(await (await part()).json()).toEqual({ [key]: 'body' })
        await stopServer()
        await startServer()
        expect(await (await part()).json()).toEqual({ [key]: 'body' })
        await write({ ...db, modules: [] })
        expect((await part()).status).toBe(409)
    })

    it('needs a login', async () => {
        const res = await fetch(`${base}/api/db/sync`, { method: 'POST' })
        expect(res.status).toBeGreaterThanOrEqual(400)
        expect(res.headers.get('x-db-etag')).toBeNull()
    })
})
