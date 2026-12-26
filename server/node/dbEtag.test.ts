import { describe, expect, it, vi } from 'vitest'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)
const { createDatabaseEtag } = require('./db-etag.cjs')
const { clonePatchSnapshot } = require('./patch-selective-clone.cjs')
const { encodeRisuSaveLegacy } = require('./utils.cjs')

const make = () => ({
    name: 'x', count: 1,
    characters: [{ chaId: 'a', desc: 'one' }, { chaId: 'b', desc: 'two' }],
    plugins: [{ name: 'p', script: 'long' }],
    modules: [],
})
const fresh = (db: any) => createDatabaseEtag(encodeRisuSaveLegacy)(db)

describe('database etag', () => {
    it('is the same for the same content, whatever was kept before', () => {
        const etag = createDatabaseEtag(encodeRisuSaveLegacy)
        let db: any = make()
        etag(db)
        for (let i = 0; i < 20; i++) {
            const path = ['/characters/0/desc', '/count', '/plugins/0/script', '/modules/0'][i % 4]
            const next = clonePatchSnapshot(db, [{ op: 'replace', path, value: i }])
            if (path === '/count') next.count = 100 + i
            else if (path.startsWith('/characters')) next.characters[0].desc = `v${i}`
            else if (path.startsWith('/plugins')) next.plugins[0].script = `s${i}`
            else next.modules.push({ id: `m${i}` })
            const before = etag(db)
            expect(etag(next)).toBe(fresh(structuredClone(next)))
            expect(etag(next)).not.toBe(before)
            expect(etag(db)).toBe(before)
            db = next
        }
    })

    it('tells apart values that moved between keys, and a missing key from an empty one', () => {
        expect(fresh({ a: 1, b: 2 })).not.toBe(fresh({ a: 2, b: 1 }))
        expect(fresh({ a: { x: 1 }, b: {} })).not.toBe(fresh({ a: {}, b: { x: 1 } }))
        expect(fresh({ a: null })).not.toBe(fresh({}))
        expect(fresh({ a: '1' })).not.toBe(fresh({ a: 1 }))
    })

    it('encodes only the branches a save replaced', () => {
        const encode = vi.fn((v: any) => encodeRisuSaveLegacy(v))
        const etag = createDatabaseEtag(encode)
        const db = make()
        etag(db)
        encode.mockClear()
        etag({ ...db, modules: [{ id: 'm' }] })
        const encoded = encode.mock.calls.map(([v]) => v).filter(v => typeof v === 'object')
        expect(encoded).toEqual([[{ id: 'm' }]])
    })
})
