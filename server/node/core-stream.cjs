'use strict';

// Streaming text goes core -> server as the full message every poll (loopback,
// cheap) but server -> phone as only the appended tail, so a long reply does
// not resend its whole body every 300ms over mobile data. Returns the SSE
// fields for one update: { from, append } when `text` extends `prev`, else
// { text } (first update, or the text changed before its end, e.g. a script
// rewrote it mid-stream). null when nothing changed.
function streamUpdate(prev, text) {
    if (typeof prev === 'string' && prev.length > 0 && text.startsWith(prev)) {
        if (text.length === prev.length) return null;
        return { from: prev.length, append: text.slice(prev.length) };
    }
    if (prev === text) return null;
    return { text };
}

module.exports = { streamUpdate };
