import { describe, expect, it } from 'vitest'
import { createRequire } from 'node:module'
const { streamUpdate } = createRequire(import.meta.url)('./core-stream.cjs')

describe('streamUpdate (server -> phone streaming deltas)', () => {
    it('sends the full text for the first update', () => {
        expect(streamUpdate(undefined, '안녕')).toEqual({ text: '안녕' })
        expect(streamUpdate('', '안녕')).toEqual({ text: '안녕' })
    })

    it('sends only the appended tail when the text grows', () => {
        expect(streamUpdate('안녕', '안녕하세요')).toEqual({ from: 2, append: '하세요' })
    })

    it('sends nothing when the text did not change', () => {
        expect(streamUpdate('안녕', '안녕')).toBeNull()
        expect(streamUpdate('', '')).toBeNull()
    })

    it('falls back to the full text when an earlier part changed', () => {
        expect(streamUpdate('안녕하세요', '반가워요')).toEqual({ text: '반가워요' })
        expect(streamUpdate('안녕하세요', '안녕')).toEqual({ text: '안녕' })
    })
})
