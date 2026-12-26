import { describe, expect, test } from 'vitest'

const { createPluginCodeStore, PLUGIN_CODE_PREFIX } = require('./plugin-code.cjs')

function setup() {
    const rows = new Map<string, Buffer>()
    const times = new Map<string, number>()
    const clock = { now: 1_000_000_000_000 }
    const store = createPluginCodeStore({
        kvGet: (key: string) => rows.get(key) ?? null,
        kvSet: (key: string, value: Buffer) => { rows.set(key, value); times.set(key, clock.now) },
        kvSize: (key: string) => rows.get(key)?.length ?? null,
        kvList: (prefix: string) => [...rows.keys()].filter((key) => key.startsWith(prefix)),
        kvDel: (key: string) => { rows.delete(key) },
        kvGetUpdatedAt: (key: string) => times.get(key) ?? null,
        now: () => clock.now,
    })
    return { rows, clock, store }
}

const db = { theme: 'x', plugins: [
    { name: 'a', script: 'code a 가', version: '3.0', enabled: true },
    { name: 'b', script: 'code b', version: '2.1' },
    { name: 'c', script: '', version: '3.0' },
] }

describe('plugin code store', () => {
    test('strip and hydrate give back the same bytes, in the same order', () => {
        const { store } = setup()
        const before = JSON.stringify(db)
        const stripped = store.strip(db)
        expect(JSON.stringify(db)).toBe(before)
        expect(stripped.plugins[0]).toEqual({ name: 'a', scriptRef: { sha256: expect.any(String), length: 8 }, version: '3.0', enabled: true })
        expect(stripped.plugins[1]).toBe(db.plugins[1])
        expect(stripped.plugins[2]).toBe(db.plugins[2])
        expect(JSON.stringify(store.hydrate(stripped))).toBe(before)
        expect(store.strip({ characters: [] })).toEqual({ characters: [] })
    })

    test('code that UTF-8 cannot carry stays inline', () => {
        const { store, rows } = setup()
        const odd = { plugins: [{ name: 'a', script: 'x\ud800y', version: '3.0' }] }
        expect(store.strip(odd)).toEqual(odd)
        expect(rows.size).toBe(0)
    })

    test('hydrate throws rather than dropping code that is missing or damaged', () => {
        const { store, rows } = setup()
        const stripped = store.strip(db)
        const key = PLUGIN_CODE_PREFIX + stripped.plugins[0].scriptRef.sha256
        rows.set(key, Buffer.from('cut'))
        expect(() => store.hydrate(stripped)).toThrow('"a" is missing')
        rows.delete(key)
        expect(() => store.hydrate(stripped)).toThrow('"a" is missing')
        expect(() => store.hydrate({ plugins: [{ name: 'z', scriptRef: null }] })).toThrow('"z" is missing')
    })

    test('inline code wins over a reference beside it', () => {
        const { store } = setup()
        const ref = store.put('old')
        expect(store.hydrate({ plugins: [{ name: 'a', scriptRef: ref, script: 'new' }] })).toEqual({ plugins: [{ name: 'a', script: 'new' }] })
    })

    test('prune deletes only old code nothing refers to', () => {
        const { store, clock, rows } = setup()
        const stripped = store.strip(db)
        store.put('unused')
        store.prune(stripped)
        expect(rows.size).toBe(2)
        clock.now += 8 * 24 * 60 * 60 * 1000
        const fresh = store.put('just uploaded')
        store.prune(stripped)
        expect([...rows.keys()].sort()).toEqual([stripped.plugins[0].scriptRef.sha256, fresh.sha256].map((sha) => PLUGIN_CODE_PREFIX + sha).sort())
    })
})
