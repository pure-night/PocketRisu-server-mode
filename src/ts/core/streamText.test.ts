import { describe, expect, it } from 'vitest'
import { applyStreamEvent } from './streamText'

describe('applyStreamEvent (phone side of streaming deltas)', () => {
    it('takes the full text as is', () => {
        expect(applyStreamEvent(undefined, { text: '안녕' })).toBe('안녕')
        expect(applyStreamEvent('이전 글', { text: '새 글' })).toBe('새 글')
    })

    it('appends a tail that starts where the current text ends', () => {
        expect(applyStreamEvent('안녕', { from: 2, append: '하세요' })).toBe('안녕하세요')
    })

    it('refuses a tail after a missed update', () => {
        expect(applyStreamEvent('안', { from: 2, append: '하세요' })).toBeNull()
        expect(applyStreamEvent('안녕하', { from: 2, append: '하세요' })).toBeNull()
    })

    it('refuses a tail when nothing was received yet', () => {
        expect(applyStreamEvent(undefined, { from: 0, append: '안녕' })).toBeNull()
    })

    it('refuses malformed events', () => {
        expect(applyStreamEvent('안녕', {})).toBeNull()
        expect(applyStreamEvent('안녕', { from: '2', append: '하' })).toBeNull()
    })
})
