'use strict';
// A long text (a plugin's stored value) read again after a small change. The
// reader names the pieces of the text it has by hash and gets the new text as
// runs of those pieces plus what is new. MUST cut and hash exactly like
// src/ts/storage/textPatch.ts (a unit test compares the two).

const { hash64 } = require('./chatFingerprint.cjs');

// Boundaries depend only on the text around them, so an edit changes the
// pieces it touches and no others
const MIN_CHARS = 512;
const MAX_CHARS = 8192;
const MASK = 0x7ff; // about 2,500 characters a piece

function splitText(text) {
    const pieces = [];
    let start = 0;
    while (start < text.length) {
        const end = Math.min(start + MAX_CHARS, text.length);
        let cut = end;
        let hash = 0;
        for (let i = start + MIN_CHARS; i < end; i++) {
            hash = ((hash << 1) + Math.imul(text.charCodeAt(i) + 1, 2654435761)) | 0;
            if (((hash >>> 16) & MASK) === 0) { cut = i + 1; break; }
        }
        pieces.push(text.slice(start, cut));
        start = cut;
    }
    return pieces;
}

/** `held`: hashes of the reader's pieces. Parts are `[from, count]` of those, or new text. */
function encodeTextPatch(text, held) {
    const at = new Map();
    held.forEach((hash, index) => { if (!at.has(hash)) at.set(hash, index); });
    const parts = [];
    for (const piece of splitText(text)) {
        const index = at.get(hash64(piece));
        const last = parts[parts.length - 1];
        if (index === undefined) {
            if (typeof last === 'string') parts[parts.length - 1] = last + piece;
            else parts.push(piece);
        } else if (Array.isArray(last) && last[0] + last[1] === index) last[1]++;
        else parts.push([index, 1]);
    }
    return { hash: hash64(text), parts };
}

module.exports = { splitText, encodeTextPatch };
