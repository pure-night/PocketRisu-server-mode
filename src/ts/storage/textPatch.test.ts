import { describe, expect, test } from 'vitest'
import { createRequire } from 'node:module'
import { applyTextPatch, splitText } from './textPatch'
import { hash64 } from './chatFingerprint'

const server = createRequire(import.meta.url)('../../../server/node/textPatch.cjs')

function longText(length: number) {
    let out = ''
    for (let x = 1; out.length < length;) {
        x = (Math.imul(x, 1664525) + 1013904223) >>> 0
        out += `{"id":${x % 9000},"말":"${'가나다라🚉'[x % 5]}${x.toString(36)}"},`
    }
    return out
}
const read = (held: string, now: string) => {
    const pieces = splitText(held)
    const patch = JSON.parse(JSON.stringify(server.encodeTextPatch(now, pieces.map(hash64))))
    const sent = patch.parts.filter((part: unknown) => typeof part === 'string').join('').length
    return { text: applyTextPatch(pieces, patch), sent }
}

describe('text patch', () => {
    const base = longText(400_000)

    test('client and server cut the same way', () => {
        for (const text of ['', 'short', base, 'a'.repeat(30_000), base.slice(1)]) {
            const pieces = splitText(text)
            expect(pieces).toEqual(server.splitText(text))
            expect(pieces.join('')).toBe(text)
        }
        expect(splitText(base).length).toBeGreaterThan(100)
        expect(splitText(base).length).toBeLessThan(300)
    })

    test.each<[string, (s: string) => string]>([
        ['nothing changed', (s) => s],
        ['added in front', (s) => 'new entry' + s],
        ['edited in the middle', (s) => s.slice(0, 200_000) + 'EDIT' + s.slice(200_010)],
        ['cut at both ends', (s) => s.slice(5000, -5000)],
        ['added at the end', (s) => s + 'tail'],
    ])('%s: little is sent', (_name, change) => {
        const now = change(base)
        const { text, sent } = read(base, now)
        expect(text).toBe(now)
        expect(sent).toBeLessThan(20_000)
    })

    test('unrelated texts and repeated content still come out right', () => {
        expect(read('other', base).text).toBe(base)
        expect(read('', base).text).toBe(base)
        const repeated = base.slice(0, 50_000).repeat(4)
        expect(read(base, repeated).text).toBe(repeated)
    })

    test('a result that is not the text on the server is refused', () => {
        const pieces = splitText(base)
        const patch = server.encodeTextPatch(base, pieces.map(hash64))
        expect(() => applyTextPatch(['x', ...pieces.slice(1)], patch)).toThrow('does not fit')
    })
})
