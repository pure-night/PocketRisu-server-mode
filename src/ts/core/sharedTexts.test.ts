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

test('a growing text travels as what was added', () => {
    const out = new SentTexts(), into = new ReceivedTexts()
    let text = long('가', 300), sent = 0
    for (let i = 0; i < 100; i++) {
        text += ` 조각${i} 😀`
        const packed = wire(out.pack(`<p>${text}</p>`))
        if (i > 0) sent += JSON.stringify(packed).length
        expect(into.unpack(packed)).toBe(`<p>${text}</p>`)
    }
    expect(sent).toBeLessThan(100 * 80)
})

test('a change in the middle, a repeat and an unrelated text all arrive whole', () => {
    const out = new SentTexts(), into = new ReceivedTexts()
    const texts = [long('a') + 'x' + long('b'), long('a') + 'yy' + long('b'), long('a') + long('b'), long('c'), long('a'), long('a') + 'x' + long('b')]
    for (const text of texts) expect(into.unpack(wire(out.pack(text)))).toBe(text)
})

test('a change to a text this side does not have, or one that does not fit it, is reported', () => {
    const into = new ReceivedTexts()
    const change = { n: 2, like: 1, head: 500, tail: 400, add: 'x' }
    expect(into.unpack(change)).toBeUndefined()
    into.unpack({ n: 1, text: long('a', 600) })
    for (const bad of [change, { ...change, head: -1 }, { ...change, tail: 0.5 }, { ...change, add: 3 }]) expect(into.unpack(bad)).toBeUndefined()
    expect(into.unpack({ ...change, head: 10, tail: 5 })).toBe(long('a', 10) + 'x' + long('a', 5))
})

test('no change refers to a text from before starting over', () => {
    const out = new SentTexts()
    out.pack(long('a', 5_000_000))
    expect(out.pack(long('a', 5_000_001))).toMatchObject({ reset: true, text: long('a', 5_000_001) })
    out.clear()
    expect(out.pack(long('a', 5_000_002))).toHaveProperty('text')
})
