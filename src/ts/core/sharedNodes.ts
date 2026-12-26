// The page's own changes on the plugin UI channel. A chat redraw replaces every
// message on screen with new elements that mostly look like the old ones, so an
// element the other side has seen before goes as the number of its content
// (see sharedTexts.ts) and the first of its new ids.

import type { DomBatch, SNode, SShadow } from 'src/ts/plugins/apiV3/domSync'
import type { PackedText, ReceivedTexts, SentTexts } from './sharedTexts'

// A larger element is sent as its parts, so a change in one leaves the others known.
const MAX_CHARS = 4 * 1024
const MIN_CHARS = 64

type Content = string | { n: string, ns?: string, a?: Record<string, string>, c?: Content[], s?: Content[] }

function splitId(id: string): [string, number] | null {
    const at = id.lastIndexOf('_') + 1
    const number = Number(id.slice(at))
    return at > 0 && Number.isSafeInteger(number) && id.slice(at) === String(number) ? [id.slice(0, at), number] : null
}

/** What the element looks like, without ids; null when its ids cannot be counted up from `first` or it is too large. */
function contentOf(node: SNode, first: string): string | null {
    const start = splitId(first)
    if (!start) return null
    let next = start[1]
    let chars = 0
    const isNext = (id: string) => id === start[0] + next++
    const list = (nodes: SNode[]): Content[] | null => {
        const out: Content[] = []
        for (const child of nodes) {
            const content = walk(child)
            if (content === null) return null
            out.push(content)
        }
        return out
    }
    const walk = (at: SNode): Content | null => {
        if ('r' in at || !isNext(at.i)) return null
        if ('x' in at) {
            chars += at.x.length
            return chars > MAX_CHARS ? null : at.x
        }
        for (const [name, value] of Object.entries(at.a ?? {})) chars += name.length + value.length
        if (chars > MAX_CHARS) return null
        const content: Exclude<Content, string> = { n: at.n, ns: at.ns, a: at.a }
        if (at.c) {
            const children = list(at.c)
            if (!children) return null
            content.c = children
        }
        if (at.s) {
            if (!isNext(at.s.i)) return null
            const children = list(at.s.c)
            if (!children) return null
            content.s = children
        }
        return content
    }
    const content = walk(node)
    return content === null ? null : JSON.stringify(content)
}

function nodeOf(content: Content, first: string): SNode {
    const [prefix, start] = splitId(first)!
    let next = start
    const id = () => prefix + next++
    const build = (at: Content): SNode => {
        if (typeof at === 'string') return { i: id(), x: at }
        const node: Extract<SNode, { n: string }> = { i: id(), n: at.n }
        if (at.ns !== undefined) node.ns = at.ns
        if (at.a) node.a = at.a
        if (at.c) node.c = at.c.map(build)
        if (at.s) node.s = { i: id(), c: at.s.map(build) }
        return node
    }
    return build(content)
}

// Both walks visit a batch in the same order: a number may refer to a text that
// came earlier in the same batch.
function mapBatch(batch: any, node: (n: any) => any, text: (t: any) => any): any {
    const out = { ...batch }
    if (batch.ch) out.ch = batch.ch.map((e: any) => ({ ...e, c: e.c.map(node) }))
    if (batch.at) {
        out.at = batch.at.map((e: any) => ({
            ...e, a: Object.fromEntries(Object.entries(e.a).map(([name, value]) => [name, value === null ? null : text(value)])),
        }))
    }
    if (batch.tx) out.tx = batch.tx.map((e: any) => ({ ...e, x: text(e.x) }))
    if (batch.sr) out.sr = batch.sr.map((e: any) => ({ ...e, s: { ...e.s, c: e.s.c.map(node) } }))
    return out
}

function mapInside(at: any, node: (n: any) => any): any {
    const out = { ...at }
    if (at.c) out.c = at.c.map(node)
    if (at.s) out.s = { ...at.s, c: (at.s as SShadow).c.map(node) }
    return out
}

export function packBatch(batch: DomBatch, sent: SentTexts): unknown {
    const node = (at: SNode): unknown => {
        if ('r' in at) return at
        if ('x' in at) return { ...at, x: sent.pack(at.x) }
        const content = contentOf(at, at.i)
        if (content === null) return mapInside(at, node)
        return content.length < MIN_CHARS ? at : { i: at.i, t: sent.pack(content, MIN_CHARS) }
    }
    return mapBatch(batch, node, (text: string): PackedText => sent.pack(text))
}

/** null when it refers to something this side does not have. */
export function unpackBatch(batch: unknown, received: ReceivedTexts): DomBatch | null {
    let missing = false
    const text = (packed: unknown) => {
        const value = received.unpack(packed)
        if (value === undefined) missing = true
        return value ?? ''
    }
    const node = (at: any): SNode => {
        if ('t' in at) {
            const content = text(at.t)
            return missing ? { i: at.i, x: '' } : nodeOf(JSON.parse(content), at.i)
        }
        if ('x' in at) return { ...at, x: text(at.x) }
        return mapInside(at, node)
    }
    const out = mapBatch(batch, node, text)
    return missing ? null : out
}
