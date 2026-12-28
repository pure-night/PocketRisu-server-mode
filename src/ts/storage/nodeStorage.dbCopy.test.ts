import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { encodeDbSync } = require('../../../server/node/db-sync.cjs')

const stored: { info: any, data: Uint8Array | null, plugins: any } = { info: null, data: null, plugins: null }

vi.mock('../alert', () => ({
    alertInput: vi.fn(async () => { throw new Error('asked for the password') }),
    waitAlert: vi.fn(),
    notifyError: vi.fn(),
}))
vi.mock('./risuSave', () => ({ decodeRisuSave: vi.fn(), encodeRisuSaveLegacy: vi.fn() }))
vi.mock('./database.svelte', () => ({ normalizeChat: (chat: any) => chat }))
vi.mock('./dbCopy', async (original) => ({
    ...await original<typeof import('./dbCopy')>(),
    isDbCopySupported: () => true,
    indexedDbCopy: {
        info: async () => stored.info,
        data: async () => stored.data,
        put: async (info: any, data: Uint8Array) => { stored.info = info; stored.data = data },
        plugins: async () => stored.plugins,
        putPlugins: async (values: any) => { stored.plugins = values },
        clear: async () => { stored.info = null; stored.data = null; stored.plugins = null },
    },
}))

const { NodeStorage } = await import('./nodeStorage')

const text = (value: Uint8Array | null) => Buffer.from(value!).toString()

/** A server holding `db`, answering both routes. */
function server(state: { db: string, etag: string, sync?: () => Response }) {
    return vi.fn(async (input: any, init: RequestInit) => {
        const headers = new Headers(init.headers)
        if (String(input) === '/api/db/sync') {
            if (state.sync) return state.sync()
            if (headers.get('if-none-match') === state.etag) return new Response(null, { status: 304, headers: { 'x-db-etag': state.etag } })
            return new Response(encodeDbSync(Buffer.from(state.db), Buffer.from(init.body as Uint8Array)), { headers: { 'x-db-etag': state.etag } })
        }
        return new Response(state.db, { headers: { 'x-db-etag': state.etag } })
    })
}

function storageFor(fetchMock: any) {
    ;(NodeStorage as any).sessionInitialized = true
    ;(NodeStorage as any).sessionPending = null
    const storage = new NodeStorage(fetchMock, { maxRetries: 0, delay: async () => {} })
    storage.authChecked = true
    vi.spyOn(storage, 'createAuth').mockResolvedValue('token')
    return storage
}

const paths = (fetchMock: any) => fetchMock.mock.calls.map((call: any[]) => String(call[0]))

describe('NodeStorage.loadDatabase', () => {
    beforeEach(() => {
        vi.useFakeTimers()
        stored.info = null
        stored.data = null
        stored.plugins = null
    })
    afterEach(() => {
        vi.useRealTimers()
        vi.unstubAllGlobals()
        ;(NodeStorage as any).coreMode = false
    })

    test('keeps a copy after the first load and reuses it while nothing changed', async () => {
        const fetchMock = server({ db: 'first', etag: 'e1' })
        const storage = storageFor(fetchMock)
        expect(text(await storage.loadDatabase())).toBe('first')
        expect(storage._lastDbEtag).toBe('e1')
        expect(stored.info).toBeNull()
        await vi.runAllTimersAsync()
        expect(stored.info.etag).toBe('e1')

        const again = storageFor(fetchMock)
        expect(text(await again.loadDatabase())).toBe('first')
        expect(again._lastDbEtag).toBe('e1')
        expect(paths(fetchMock)).toEqual(['/api/db/sync', '/api/db/sync'])
    })

    test('a projected copy has its own cache tag and a rollback downloads full records', async () => {
        const state = { db: 'full', etag: 'e1', sync: () => new Response(encodeDbSync(Buffer.from('parts'), null),
            { headers: { 'x-db-etag': 'e1', 'x-db-parts': '1' } }) }
        const compact = storageFor(server(state))
        expect(text(await compact.loadDatabase())).toBe('parts')
        await vi.runAllTimersAsync()
        expect(stored.info.etag).toBe('parts1:e1')
        const again = storageFor(server({ ...state, sync: () => new Response(null, { status: 304, headers: { 'x-db-parts': '1' } }) }))
        expect(text(await again.loadDatabase())).toBe('parts')
        expect(again._lastDbEtag).toBe('e1')
        const old = storageFor(server({ db: 'full', etag: 'e1' }))
        expect(text(await old.loadDatabase())).toBe('full')
    })

    test('takes the new database over the copy once it changed', async () => {
        const state = { db: 'first', etag: 'e1' }
        await storageFor(server(state)).loadDatabase()
        await vi.runAllTimersAsync()
        state.db = 'second'
        state.etag = 'e2'
        const storage = storageFor(server(state))
        expect(text(await storage.loadDatabase())).toBe('second')
        expect(storage._lastDbEtag).toBe('e2')
        await vi.runAllTimersAsync()
        expect(stored.info.etag).toBe('e2')
        expect(text(stored.data)).toBe('second')
    })

    test.each([
        ['the server has no such route', () => {}, () => new Response('', { status: 404 })],
        ['the answer is damaged', () => {}, () => new Response('junk', { headers: { 'x-db-etag': 'e1' } })],
    ])('downloads everything when %s', async (_name, damage, sync) => {
        const state: Parameters<typeof server>[0] = { db: 'first', etag: 'e1' }
        await storageFor(server(state)).loadDatabase()
        await vi.runAllTimersAsync()
        damage()
        state.sync = sync
        const fetchMock = server(state)
        const storage = storageFor(fetchMock)
        vi.spyOn(console, 'warn').mockImplementation(() => {})
        expect(text(await storage.loadDatabase())).toBe('first')
        expect(storage._lastDbEtag).toBe('e1')
        expect(paths(fetchMock).at(-1)).toBe('/api/read')
    })

    test.each([
        ['nothing changed', 'first', 'e1'],
        ['the database changed', 'second', 'e2'],
    ])('replaces a copy that lost its data when %s', async (_name, db, etag) => {
        await storageFor(server({ db: 'first', etag: 'e1' })).loadDatabase()
        await vi.runAllTimersAsync()
        stored.data = null
        const fetchMock = server({ db, etag })
        expect(text(await storageFor(fetchMock).loadDatabase())).toBe(db)
        await vi.runAllTimersAsync()
        expect(stored.info.etag).toBe(etag)
        expect(text(stored.data)).toBe(db)
        expect(paths(fetchMock)).not.toContain('/api/read')
    })

    test('a save waiting for it takes only the changes, and gives up once when no answer comes', async () => {
        await storageFor(server({ db: 'first', etag: 'e1' })).loadDatabase()
        await vi.runAllTimersAsync()
        const fetchMock = server({ db: 'second', etag: 'e2' })
        expect(text(await storageFor(fetchMock).loadDatabase({ saveDeadline: true }))).toBe('second')
        expect(paths(fetchMock)).toEqual(['/api/db/sync'])

        const silent = vi.fn(() => new Promise<Response>(() => {}))
        const storage = storageFor(silent)
        storage._lastDbEtag = 'held'
        const failed = expect(storage.loadDatabase({ saveDeadline: true })).rejects.toMatchObject({ name: 'TimeoutError' })
        await vi.runAllTimersAsync()
        await failed
        expect(paths(silent)).toEqual(['/api/db/sync'])
        expect(storage._lastDbEtag).toBe('held')
    })

    test('deletes the copy when the server rejects the login', async () => {
        stored.info = { etag: 'e1' }
        stored.data = new Uint8Array([1])
        vi.stubGlobal('fetch', vi.fn(async () => Response.json({ status: 'incorrect' })))
        const storage = storageFor(server({ db: 'first', etag: 'e1' }))
        storage.authChecked = false
        await expect(storage.loadDatabase()).rejects.toThrow()
        expect(stored.info).toBeNull()
        expect(stored.data).toBeNull()
    })

    describe('plugin storage values', () => {
        const values: Record<string, string> = {}
        const sent: string[] = []
        const pluginServer = () => vi.fn(async (_input: any, init: RequestInit) => {
            const held = init.method === 'POST' ? new Map<string, string>(JSON.parse(String(init.body)).held) : null
            const lines = Object.entries(values).map(([key, text]) => {
                if (held?.get(key) === `h:${text}`) return JSON.stringify([key])
                sent.push(key)
                return JSON.stringify(held ? [key, text, `h:${text}`] : [key, text])
            })
            return new Response(lines.join('\n') + '\n')
        })
        const load = async (fetchMock = pluginServer()) => {
            sent.length = 0
            const got: Record<string, string> = {}
            await storageFor(fetchMock).getPluginStorageAll((key, text) => { got[key] = text })
            await vi.runAllTimersAsync()
            return got
        }
        beforeEach(() => {
            for (const key of Object.keys(values)) delete values[key]
            Object.assign(values, { a: '"1"', b: '{"x":2}', c: '[3]' })
        })

        test('only the changed ones are downloaded, and all of them are delivered', async () => {
            expect(await load()).toEqual(values)
            expect(sent).toEqual(['a', 'b', 'c'])
            expect(await load()).toEqual(values)
            expect(sent).toEqual([])

            values.b = '{"x":5}'
            delete values.c
            values.d = '"new"'
            expect(await load()).toEqual({ a: '"1"', b: '{"x":5}', d: '"new"' })
            expect(sent).toEqual(['b', 'd'])
            expect(await load()).toEqual(values)
            expect(sent).toEqual([])
            expect([...stored.plugins.keys()]).toEqual(['a', 'b', 'd'])
        })

        test('a removed value alone also leaves the copy', async () => {
            await load()
            delete values.a
            expect(await load()).toEqual(values)
            expect([...stored.plugins.keys()]).toEqual(['b', 'c'])
        })

        test('an answer that breaks off is not kept, and is an error as before', async () => {
            const broken = vi.fn(async () => new Response(new ReadableStream({
                start(controller) {
                    controller.enqueue(new TextEncoder().encode('["a","1","h"]\n'))
                    controller.error(new Error('cut'))
                },
            })))
            await expect(load(broken as any)).rejects.toThrow('cut')
            await vi.runAllTimersAsync()
            expect(stored.plugins).toBeNull()
            await expect(load(vi.fn(async () => new Response('["a"]\n')) as any)).rejects.toThrow('does not have')
        })

        test('the server core reads them as before', async () => {
            ;(NodeStorage as any).coreMode = true
            const fetchMock = pluginServer()
            expect(await load(fetchMock)).toEqual(values)
            expect(fetchMock.mock.calls[0][1].method).toBe('GET')
            expect(stored.plugins).toBeNull()
        })
    })

    test('the server core never keeps a copy', async () => {
        ;(NodeStorage as any).coreMode = true
        const fetchMock = server({ db: 'first', etag: 'e1' })
        expect(text(await storageFor(fetchMock).loadDatabase())).toBe('first')
        await vi.runAllTimersAsync()
        expect(stored.info).toBeNull()
        expect(paths(fetchMock)).toEqual(['/api/read'])
    })
})
