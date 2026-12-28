import { afterEach, expect, test, vi } from 'vitest'
import { createRequire } from 'node:module'
import { applyPatch } from 'fast-json-patch'
import { compactDatabase, deferred, installParts, loadParts, releaseParts, retainPluginParts } from './dbParts.svelte'
import { mergeServerDbWithTrackedLocalChanges } from './rebaseMerge'

vi.mock('./database.svelte', () => ({}))
vi.mock('./chatStorage', () => ({ chatToStub: (c: any) => c }))
vi.mock('../globalApi.svelte', () => ({ forageStorage: { realStorage: null } }))
const { RisuSavePatcher, calculateHash } = await import('./risuSave')
const { projectDatabase, readParts } = createRequire(import.meta.url)('../../../server/node/db-parts.cjs')

const save: any = { character: [], modules: true, chat: [] }
function setup() {
    const full = { characters: [], modules: ['a', 'b'].map(id => ({ id, name: id, lorebook: [{ bookVersion: 2, content: id }] })) }
    const base = projectDatabase(full)
    const db = $state(structuredClone(base))
    const raw = structuredClone(base)
    installParts(raw)
    db.modules = raw.modules
    const fetch = vi.fn(async (_url, init) => Response.json(readParts(full, JSON.parse(init.body).keys)))
    vi.stubGlobal('fetch', fetch)
    return { full, base, db, fetch }
}
afterEach(() => vi.unstubAllGlobals())

test('character edit survives failure and retry, reorder sends complete bodies', async () => {
    const full = { modules: [], characters: ['a', 'b'].map(chaId => ({
        chaId, desc: chaId.repeat(400), globalLore: [{ content: chaId }], chats: [],
    })) }
    const base = projectDatabase(full)
    const live = structuredClone(base)
    installParts(live)
    const db = $state(live)
    const patcher = new RisuSavePatcher()
    await patcher.init(base)
    const snapshot = patcher.snapshot()
    expect(calculateHash(base)).toBe(calculateHash(full))
    vi.stubGlobal('fetch', vi.fn(async (_url, init) => Response.json(readParts(full, JSON.parse(init.body).keys))))
    await loadParts([db.characters[1]])
    db.characters[1].desc = 'changed'
    const first = await patcher.set(db, save)
    expect(first.patch).toEqual([{ op: 'replace', path: '/characters/1/desc', value: 'changed' }])
    patcher.restore(snapshot)
    releaseParts(db.characters, new Set())
    expect(await patcher.set(db, save)).toEqual(first)
    db.characters.reverse()
    const structural = await patcher.set(db, save)
    expect(structural.patch[0].value).toEqual([{ ...full.characters[1], desc: 'changed' }, full.characters[0]])
})

test('interrupted batch refuses a wrong body before installing any field', async () => {
    const { db, fetch, base } = setup()
    fetch.mockResolvedValueOnce(Response.json(Object.fromEntries(base.modules.map((m: any) => [m.lorebook.__risuPart, ['wrong']]))))
    await expect(loadParts(db.modules)).rejects.toThrow('mismatch')
    expect(compactDatabase(db)).toEqual(base)
    await loadParts(db.modules)
    expect(db.modules[0].lorebook[0].content).toBe('a')
})

test('same hash, no body read for metadata, real values for snapshots and edited patches', async () => {
    const { full, base, db, fetch } = setup()
    const patcher = new RisuSavePatcher()
    await patcher.init(base)
    expect(deferred(db.modules[0], 'lorebook')).toBe(true)
    expect(calculateHash(base)).toBe(calculateHash(full))
    db.modules[0].name = 'edit'
    const meta = await patcher.set(db, save)
    expect(meta.patch).toEqual([{ op: 'replace', path: '/modules/0/name', value: 'edit' }])
    expect(fetch).not.toHaveBeenCalled()
    await loadParts([db.modules[1]])
    expect($state.snapshot(db.modules[1])).toEqual(full.modules[1])
    expect((await patcher.set(db, save)).patch).toEqual([])
    db.modules[1].lorebook[0].content = 'edited'
    releaseParts(db.modules, new Set())
    const changed = await patcher.set(db, save)
    expect(changed.patch).toEqual([{ op: 'replace', path: '/modules/1/lorebook', value: [{ bookVersion: 2, content: 'edited' }] }])
    expect(applyPatch(applyPatch(full, meta.patch).newDocument, changed.patch).newDocument.modules[1].lorebook[0].content).toBe('edited')
})

test('failure, invalid data and eviction never produce an empty field', async () => {
    const { db, base, fetch } = setup()
    fetch.mockRejectedValueOnce(Error('offline')).mockResolvedValueOnce(Response.json({}))
    await expect(loadParts(db.modules)).rejects.toThrow('offline')
    await expect(loadParts(db.modules)).rejects.toThrow('Missing')
    expect(compactDatabase(db)).toEqual(base)
    await loadParts(db.modules)
    releaseParts(db.modules, new Set())
    await loadParts(db.modules)
    expect(fetch).toHaveBeenCalledTimes(4)
    expect(compactDatabase(db)).toEqual(base)
})

test('a live V2 reference stays attached after a selection change', async () => {
    const { db } = setup()
    retainPluginParts(true)
    try {
        await loadParts(db.modules)
        const lore = db.modules[0].lorebook
        releaseParts(db.modules, new Set())
        lore[0].content = 'late edit'
        expect(compactDatabase(db).modules[0].lorebook[0].content).toBe('late edit')
    } finally {
        retainPluginParts(false)
    }
})

test('structural replacement sends complete rows and keeps the compact baseline', async () => {
    const { full, db, base } = setup()
    const patcher = new RisuSavePatcher()
    await patcher.init(base)
    await loadParts(db.modules)
    db.modules.reverse()
    expect((await patcher.set(db, save)).patch[0].value).toEqual(full.modules.reverse())
    expect((await patcher.set(db, save)).patch).toEqual([])
})

test('rebase keeps another device’s module edit alongside a local rename', () => {
    const { full, base, db } = setup()
    db.modules[0].name = 'local'
    const remote = structuredClone(full)
    remote.modules[0].lorebook[0].content = 'remote'
    const latest = projectDatabase(remote)
    const { mergedDb } = mergeServerDbWithTrackedLocalChanges(latest, compactDatabase(db), save, v => $state.snapshot(v) as typeof v, c => c, new Set(), base)
    expect(mergedDb.modules[0]).toEqual({ ...latest.modules[0], name: 'local' })
})
