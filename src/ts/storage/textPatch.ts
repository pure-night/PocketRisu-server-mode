// A long text (a plugin's stored value) read again after a small change; see
// server/node/textPatch.cjs, which MUST cut and hash exactly like this.
import { hash64 } from './chatFingerprint'

// Boundaries depend only on the text around them, so an edit changes the
// pieces it touches and no others
const MIN_CHARS = 512
const MAX_CHARS = 8192
const MASK = 0x7ff // about 2,500 characters a piece

export function splitText(text: string): string[] {
    const pieces: string[] = []
    let start = 0
    while (start < text.length) {
        const end = Math.min(start + MAX_CHARS, text.length)
        let cut = end
        let hash = 0
        for (let i = start + MIN_CHARS; i < end; i++) {
            hash = ((hash << 1) + Math.imul(text.charCodeAt(i) + 1, 2654435761)) | 0
            if (((hash >>> 16) & MASK) === 0) { cut = i + 1; break; }
        }
        pieces.push(text.slice(start, cut))
        start = cut
    }
    return pieces
}

export interface TextPatch { hash: string, parts: (string | [number, number])[] }

/** The new text; throws when it is not what the server has. */
export function applyTextPatch(pieces: string[], patch: TextPatch): string {
    const text = patch.parts.map((part) => typeof part === 'string' ? part : pieces.slice(part[0], part[0] + part[1]).join('')).join('')
    if (hash64(text) !== patch.hash) throw new Error('text patch does not fit')
    return text
}
