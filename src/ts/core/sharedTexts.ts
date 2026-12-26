// Long texts on the plugin UI channel, sent once. Every redraw asks the core to
// run the plugins on the same messages again and gets mostly the same texts
// back; the side that already has a text gets its number instead.
//
// Both ends belong to one plugin UI session: a new session starts with nothing
// shared. The plugins still run every time, on the full text.

/** A text as it travels: itself, or its number with the text when it is new to the other side. */
export type PackedText = string | { n: number; text?: string; reset?: true }

const MIN_CHARS = 256
const MAX_CHARS = 8 * 1024 * 1024

export class SentTexts {
    private numbers = new Map<string, number>()
    private chars = 0
    private next = 1
    private fresh = false

    pack(text: string, min = MIN_CHARS): PackedText {
        if (text.length < min) return text
        const known = this.numbers.get(text)
        if (known !== undefined) return { n: known }
        if (this.chars + text.length > MAX_CHARS) {
            this.numbers.clear()
            this.chars = 0
            this.fresh = true
        }
        const n = this.next++
        this.numbers.set(text, n)
        this.chars += text.length
        if (!this.fresh) return { n, text }
        this.fresh = false
        return { n, text, reset: true }
    }

    clear() {
        this.numbers.clear()
        this.chars = 0
        this.fresh = false
    }
}

export class ReceivedTexts {
    private texts = new Map<number, string>()

    /** undefined when this side does not have the text. */
    unpack(packed: unknown): string | undefined {
        if (typeof packed === 'string') return packed
        if (!packed || typeof packed !== 'object') return undefined
        const { n, text, reset } = packed as { n?: unknown; text?: unknown; reset?: unknown }
        if (typeof n !== 'number') return undefined
        if (typeof text !== 'string') return this.texts.get(n)
        if (reset === true) this.texts.clear()
        this.texts.set(n, text)
        return text
    }

    clear() {
        this.texts.clear()
    }
}
