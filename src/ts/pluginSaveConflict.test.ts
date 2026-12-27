import { afterEach, beforeAll, expect, test, vi } from 'vitest'

type Db = Record<string, any> & { characters: any[], botPresets: any[], modules: any[] }
// One preset: decoding a full write with none adds a template preset.
const initialDb = (): Db => ({ characters: [], botPresets: [{ id: 'p1', name: 'P' }], modules: [], first: 0, later: 0, remote: 0, items: ['a'] })
// Created per test from the Svelte runtime that test loads (boot resets the
// modules, and effects only track state of their own runtime).
let state: { db: Db }
let tick: () => Promise<void>

// DBState reads through to the current test's state, whichever test the
// mocked module was first loaded for.
vi.doMock('./stores.svelte', async () => ({
    DBState: { get db() { return state.db }, set db(value: Db) { state.db = value } },
    selectedCharID: (await import('svelte/store')).writable(-1),
    chatDeselected: (await import('svelte/store')).writable(false),
    selIdState: { selId: -1 },
}))
vi.doMock('./storage/database.svelte', () => ({
    getDatabase: () => state.db,
    setDatabase: (db: Db) => { state.db = db },
    getCurrentCharacter: () => null,
    isChatStub: (chat: any) => chat?._stub === true,
}))
vi.doMock('./alert', () => ({ alertError: vi.fn(), notifyError: vi.fn(), notifyInfo: vi.fn() }))
vi.doMock('./log', () => ({ addLog: vi.fn() }))
for (const id of [
    'streamsaver', './plugins/plugins.svelte', './parser/parser.svelte',
    './characterCards', './update', './gui/animation', './gui/colorscheme', './gui/guisize',
    './observer.svelte', './characters', './hotkey', './process/modules', './requestLog',
]) vi.doMock(id, () => ({}))
vi.doMock('./util', () => ({ sleep: (ms: number) => new Promise(r => setTimeout(r, ms)) }))
vi.doMock('./platform', () => ({ supportsPatchSync: true, isNodeServer: true }))

// Same fetch boundary as saveLoop.test.ts, limited to patching and rebase reads.
async function fakeServer(start: Db) {
    const { calculateHash, encodeRisuSaveLegacy } = await import('./storage/risuSave')
    const { applyPatch } = await import('fast-json-patch')
    const server = { db: structuredClone(start), rev: 0, loseReply: false }
    const foreign = (mutate: (db: Db) => void) => { mutate(server.db); server.rev++ }
    const etag = () => 'e' + server.rev
    const fetchImpl = async (input: RequestInfo | URL, init: RequestInit = {}): Promise<Response> => {
        if (String(input).startsWith('/api/read')) {
            return new Response(encodeRisuSaveLegacy(server.db), { headers: { 'x-db-etag': etag() } })
        }
        if (!String(input).startsWith('/api/patch')) return new Response(null,{status:404})
        const body = JSON.parse(String(init.body))
        if (body.expectedHash !== calculateHash(server.db).toString(16)) {
            return Response.json({error:'hash mismatch',currentEtag:etag()},{status:409})
        }
        if (body.patch.length) foreign(db => applyPatch(db,body.patch,true))
        if (server.loseReply) {
            server.loseReply = false
            return new Promise<Response>((_, reject) => init.signal?.addEventListener('abort',
                () => reject(new DOMException('Aborted','AbortError'))))
        }
        return Response.json({success:true,etag:etag()})
    }
    return { server, foreign, fetchImpl }
}

async function boot(start: Db, core = false) {
    vi.resetModules()
    state = (await import('svelte/internal/client')).proxy({ db: structuredClone(start) })
    tick = (await import('svelte')).tick
    const api = await import('./globalApi.svelte')
    const fake = await fakeServer(start)
    globalThis.fetch = fake.fetchImpl as typeof fetch
    await api.forageStorage.Init()
    const storage = api.forageStorage.realStorage as any
    storage.constructor.sessionInitialized = true
    storage.constructor.sessionPending = null
    storage.authChecked = true
    vi.spyOn(storage, 'createAuth').mockResolvedValue('token')
    api.forageStorage.setDbEtag('e0')
    if (core) (await import('./core/coreFlag')).markCoreRuntime()
    api.setPatchSyncBaseline(start as any)
    state.db.plugins ??= []
    void api.saveDb()
    await tick()
    await vi.advanceTimersByTimeAsync(0)
    return { api, fake }
}

async function edit(change: (db: Db) => void) {
    change(state.db)
    await tick()
    // debounce (500 ms) + the loop's 200 ms poll
    await vi.advanceTimersByTimeAsync(1000)
    await vi.dynamicImportSettled()
}

/** Advance virtual time until the promise settles; fail past maxMs. */
async function settle<T>(promise: Promise<T>, maxMs = 10 * 60_000): Promise<T> {
    let done = false
    promise.then(() => { done = true }, () => { done = true })
    for (let elapsed = 0; !done && elapsed < maxMs; elapsed += 1000) {
        await vi.advanceTimersByTimeAsync(1000)
        await vi.dynamicImportSettled()
    }
    if (!done) throw new Error(`did not settle within ${maxMs} ms of virtual time`)
    return promise
}

const originalFetch = globalThis.fetch

beforeAll(() => {
    // Instances left over from earlier tests must not see this one's saves.
    ;(window as any).BroadcastChannel = undefined
})

afterEach(() => {
    vi.clearAllTimers()
    vi.useRealTimers()
    globalThis.fetch = originalFetch
    vi.restoreAllMocks()
})


const entry = (name: string) => ({ name, enabled:true, version:'3.0', arguments:{mode:'string'}, realArg:{mode:'a'}, scriptRef:{sha256:'a'.repeat(64), length:1} })
const changeArg = { op:'replace', path:'/plugins/0/realArg/mode', value:'core' }

test.each(['before', 'during'])('reorder %s remote patch application keeps settings attached to the correct plugin', async timing => {
    vi.useFakeTimers()
    const {api,fake} = await boot({...initialDb(), plugins:[entry('x'),entry('y')]})
    fake.foreign(db=>{db.plugins[0].realArg.mode='core'})
    api.enqueueRemoteDbEvent({type:'db-patch',origin:'core',etagBefore:'e0',etag:'e1',patch:[changeArg]})
    if (timing==='before') { state.db.plugins.reverse(); await tick() }
    const applying = api.applyPendingRemoteDbEvents()
    if (timing==='during') { await Promise.resolve(); state.db.plugins.reverse() }
    await applying
    expect(await settle(api.flushSaves())).toBe(true)
    expect(fake.server.db.plugins.map((p:any)=>[p.name,p.realArg.mode])).toEqual([['y','a'],['x','core']])
})

test('a plugin update retyping an argument starts with its new default despite an old core save', async () => {
    vi.useFakeTimers()
    const {api,fake} = await boot({...initialDb(), plugins:[entry('x')]}, true)
    fake.foreign(db=>{db.plugins[0]={...entry('x'),scriptRef:{sha256:'b'.repeat(64),length:2},arguments:{mode:'int'},realArg:{mode:0}}})
    await edit(db=>{db.plugins[0].realArg.mode='old string'})
    expect(await settle(api.flushSaves())).toBe(true)
    expect(fake.server.db.plugins[0]).toMatchObject({arguments:{mode:'int'},realArg:{mode:0}})
})

test('two first installs on a database without a plugins key survive',async()=>{
    vi.useFakeTimers()
    const {api,fake} = await boot(initialDb())
    fake.foreign(db=>{db.plugins=[entry('other')]})
    await edit(db=>{db.plugins=[entry('mine')]})
    expect(await settle(api.flushSaves())).toBe(true)
    expect(fake.server.db.plugins.map((p:any)=>p.name).sort()).toEqual(['mine','other'])
})
