// Long texts on the plugin UI channel, sent once. Every redraw asks the core to
// run the plugins on the same messages again and gets mostly the same texts
// back; the side that already has a text gets its number instead. A text that
// mostly repeats a recent one, like a reply being streamed, goes as the change.
//
// Both ends belong to one plugin UI session: a new session starts with nothing
// shared. The plugins still run every time, on the full text.

/** A text as it travels: itself, or its number with the text when it is new to
 *  the other side. `add` goes between the first `head` and last `tail`
 *  characters of text number `like`. */
export type PackedText = string | { n: number; text?: string; reset?: true } |
    { n: number; like: number; head: number; tail: number; add: string }

const MIN_CHARS = 256
const MAX_CHARS = 8 * 1024 * 1024
const RECENT = 4
const MIN_SAVED = 128

function sameEnds(a: string, b: string) {
    const max = Math.min(a.length, b.length)
    let head = 0
    while (head < max && a.charCodeAt(head) === b.charCodeAt(head)) head++
    let tail = 0
    while (tail < max - head && a.charCodeAt(a.length - 1 - tail) === b.charCodeAt(b.length - 1 - tail)) tail++
    return { head, tail }
}

export class SentTexts {
    private numbers = new Map<string, number>()
    private chars = 0
    private next = 1
    private fresh = false
    private recent: { n: number; text: string }[] = []

    pack(text: string, min = MIN_CHARS): PackedText {
        if (text.length < min) return text
        const known = this.numbers.get(text)
        if (known !== undefined) return { n: known }
        if (this.chars + text.length > MAX_CHARS) {
            this.numbers.clear()
            this.chars = 0
            this.fresh = true
            this.recent = []
        }
        const change = this.changeOf(text)
        const n = this.next++
        this.numbers.set(text, n)
        this.chars += text.length
        this.recent = [{ n, text }, ...this.recent.slice(0, RECENT - 1)]
        if (change) return { n, ...change }
        if (!this.fresh) return { n, text }
        this.fresh = false
        return { n, text, reset: true }
    }

    private changeOf(text: string) {
        let best: { like: number; head: number; tail: number } | null = null
        for (const { n, text: old } of this.recent) {
            const ends = sameEnds(old, text)
            if (ends.head + ends.tail > (best ? best.head + best.tail : MIN_SAVED)) best = { like: n, ...ends }
        }
        return best && { ...best, add: text.slice(best.head, text.length - best.tail) }
    }

    clear() {
        this.recent = []
        this.numbers.clear()
        this.chars = 0
        this.fresh = false
    }
}

const isLength = (v: unknown): v is number => Number.isSafeInteger(v) && (v as number) >= 0

export class ReceivedTexts {
    private texts = new Map<number, string>()

    /** undefined when this side does not have the text. */
    unpack(packed: unknown): string | undefined {
        if (typeof packed === 'string') return packed
        if (!packed || typeof packed !== 'object') return undefined
        const { n, text, reset } = packed as { n?: unknown; text?: unknown; reset?: unknown }
        if (typeof n !== 'number') return undefined
        if ('add' in packed) return this.change(n, packed)
        if (typeof text !== 'string') return this.texts.get(n)
        if (reset === true) this.texts.clear()
        this.texts.set(n, text)
        return text
    }

    private change(n: number, packed: object): string | undefined {
        const { like, head, tail, add } = packed as { like?: unknown; head?: unknown; tail?: unknown; add?: unknown }
        const old = typeof like === 'number' ? this.texts.get(like) : undefined
        if (old === undefined || typeof add !== 'string' || !isLength(head) || !isLength(tail) || head + tail > old.length) return undefined
        const text = old.slice(0, head) + add + old.slice(old.length - tail)
        this.texts.set(n, text)
        return text
    }

    clear() {
        this.texts.clear()
    }
}
