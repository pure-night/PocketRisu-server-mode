'use strict';

const { messageFingerprint, messageFingerprints, prefixFingerprint } = require('./chatFingerprint.cjs');

// Loading a chat the browser has a copy of (POST .../sync). The body names the
// copy's messages, 8 hex digits of each fingerprint, and its other fields. The
// answer is the chat with every message the copy has as a run `[from, count]`
// of the copy's, the unchanged fields listed in `same`, and `fp` over all
// messages, which the client checks before it uses the result.
const HASH_CHARS = 8;

function encodeChatSync(chat, held) {
    const at = new Map();
    const heldMessages = typeof held?.messages === 'string' ? held.messages : '';
    for (let i = 0; i + HASH_CHARS <= heldMessages.length; i += HASH_CHARS) {
        const hash = heldMessages.slice(i, i + HASH_CHARS);
        if (!at.has(hash)) at.set(hash, i / HASH_CHARS);
    }
    const { message, ...rest } = chat;
    const messages = Array.isArray(message) ? message : [];
    const fingerprints = messageFingerprints(messages);
    const entries = [];
    messages.forEach((entry, i) => {
        const hash = fingerprints[i].slice(0, HASH_CHARS);
        const index = at.get(hash);
        // Each message of the copy is used once: the client must not end up
        // with one object in two places.
        at.delete(hash);
        const last = entries[entries.length - 1];
        if (index === undefined) entries.push(entry);
        else if (Array.isArray(last) && last[0] + last[1] === index) last[1]++;
        else entries.push([index, 1]);
    });
    const fields = {};
    const same = [];
    for (const [key, value] of Object.entries(rest)) {
        if (held?.fields?.[key] === messageFingerprint(value)) same.push(key);
        else fields[key] = value;
    }
    return { fields, same, messages: entries, fp: prefixFingerprint(fingerprints, fingerprints.length) };
}

module.exports = { encodeChatSync };
