// The server sends a streaming reply as the whole text once ({ text }), then
// only what was appended ({ from, append }). Returns the reply text after this
// event, or null when the event cannot be applied: `from` must equal the length
// we already have, otherwise an update was missed and the caller resyncs.
export function applyStreamEvent(current: string | undefined, event: { text?: unknown, from?: unknown, append?: unknown }): string | null {
    if (typeof event.text === 'string') return event.text
    if (typeof event.append !== 'string' || typeof event.from !== 'number') return null
    if (current === undefined || current.length !== event.from) return null
    return current + event.append
}
