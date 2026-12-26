import { describe, expect, test } from 'vitest'
import { createRequire } from 'node:module'
import { assembleDatabase } from './dbCopy'

const require = createRequire(import.meta.url)
const { encodeDbSync } = require('../../../server/node/db-sync.cjs')

/** Deterministic, incompressible-looking bytes. */
function bytes(length: number, seed: number): Buffer {
    const out = Buffer.alloc(length)
    let x = seed
    for (let i = 0; i < length; i++) {
        x = (Math.imul(x, 1664525) + 1013904223) >>> 0
        out[i] = x >>> 24
    }
    return out
}

function sync(value: Buffer, copy: ReturnType<typeof assembleDatabase> | null) {
    const body = new Uint8Array(encodeDbSync(value, copy ? Buffer.from(copy.hashes) : null))
    return { body, load: () => assembleDatabase(body, copy, copy?.data ?? null) }
}

describe('database copy sync', () => {
    const first = bytes(3_000_000, 1)

    test('without a copy the whole database arrives', () => {
        const { body, load } = sync(first, null)
        expect(body.byteLength).toBeGreaterThan(first.length)
        expect(Buffer.from(load().data).equals(first)).toBe(true)
    })

    test('after an edit, an insertion and a removal only the pieces around them are sent', () => {
        const copy = sync(first, null).load()
        const second = Buffer.concat([
            first.subarray(0, 500_000), Buffer.from('inserted text'),
            first.subarray(500_000, 2_000_000),
            first.subarray(2_000_300),
        ])
        second[1_200_000] ^= 0xff
        const { body, load } = sync(second, copy)
        expect(body.byteLength).toBeLessThan(second.length / 3)
        expect(Buffer.from(load().data).equals(second)).toBe(true)
    })

    test('an unchanged database sends no data', () => {
        const copy = sync(first, null).load()
        const { body, load } = sync(first, copy)
        expect(body.byteLength).toBe(4 + copy.lengths.length * 21)
        expect(Buffer.from(load().data).equals(first)).toBe(true)
    })

    test('repeated content is put in every place it belongs', () => {
        const block = bytes(400_000, 7)
        const copy = sync(Buffer.concat([block, block]), null).load()
        const value = Buffer.concat([block, bytes(300_000, 9), block, block])
        expect(Buffer.from(sync(value, copy).load().data).equals(value)).toBe(true)
    })

    test('an answer that does not fit is refused, never half used', () => {
        const copy = sync(first, null).load()
        const partial = sync(first, copy).body
        expect(() => assembleDatabase(partial, null, null)).toThrow()
        expect(() => assembleDatabase(partial, copy, null)).toThrow()
        const full = sync(first, null).body
        expect(() => assembleDatabase(full.subarray(0, full.length - 1), null, null)).toThrow()
        expect(() => assembleDatabase(full.subarray(0, 50), null, null)).toThrow()
        expect(() => assembleDatabase(new Uint8Array([...partial, 0]), copy, copy.data)).toThrow()
    })
})
