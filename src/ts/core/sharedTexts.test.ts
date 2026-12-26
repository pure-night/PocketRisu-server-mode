import { expect, test } from 'vitest'
import { ReceivedTexts, SentTexts } from './sharedTexts'

const long = (c: string, n = 1000) => c.repeat(n)
const wire = <T>(v: T): T => JSON.parse(JSON.stringify(v))

test('a long text travels once, a short one always as itself', () => {
    const out = new SentTexts(), into = new ReceivedTexts()
    const first = wire(out.pack(long('a'))), again = wire(out.pack(long('a')))
    expect(JSON.stringify(again).length).toBeLessThan(20)
    expect(into.unpack(first)).toBe(long('a'))
    expect(into.unpack(again)).toBe(long('a'))
    expect(out.pack('short')).toBe('short')
    expect(out.pack('short')).toBe('short')
    expect(into.unpack('')).toBe('')
})

test('a full sender starts over and tells the other side to forget too', () => {
    const out = new SentTexts(), into = new ReceivedTexts()
    const old = wire(out.pack(long('a', 5_000_000)))
    into.unpack(old)
    const next = wire(out.pack(long('b', 5_000_000)))
    expect(next).toMatchObject({ reset: true })
    expect(into.unpack(next)).toBe(long('b', 5_000_000))
    expect(into.unpack({ n: (old as { n: number }).n })).toBeUndefined()
    expect(into.unpack(wire(out.pack(long('a', 1000))))).toBe(long('a', 1000))
})

test('an unknown number or a malformed value is reported, not guessed', () => {
    const into = new ReceivedTexts()
    for (const bad of [{ n: 7 }, null, undefined, 3, {}, { text: 'x' }]) expect(into.unpack(bad)).toBeUndefined()
})
