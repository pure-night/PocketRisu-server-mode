// Two-way DOM mirror used by the plugin UI relay (experiment).
//
// The phone mirrors its real document to a "shadow" document in the core,
// where the V3 plugins run. Whatever a plugin changes in the shadow comes
// back and is applied to the phone's real document. Both sides run the same
// class; nodes are matched by ids that carry the side that created them.
//
// Changes are sent as current state, not as a replay of mutation records: a
// changed parent sends its whole child list (known nodes as references, new
// ones in full), a changed attribute or text sends its current value. That
// keeps the two sides in step even when records arrive in an awkward order.

export type SNode =
    | { r: string }
    | { i: string; x: string }
    | { i: string; n: string; ns?: string; a?: Record<string, string>; c?: SNode[]; s?: SShadow }

// An element's shadow root: its own id and children.
export type SShadow = { i: string; c: SNode[] }

export type DomBatch = {
    seq: number
    // Last remote batch this side had applied when it made this one.
    ack: number
    snap?: boolean
    ch?: { i: string; c: SNode[] }[]
    at?: { i: string; a: Record<string, string | null> }[]
    tx?: { i: string; x: string }[]
    // Shadow roots attached to elements the remote already has.
    sr?: { i: string; s: SShadow }[]
}

export type DomMirrorOptions = {
    doc: Document
    // Ids this side creates start with it; anything else came from the remote.
    prefix: string
    send: (batch: DomBatch) => void
    skipAttr?: (name: string) => boolean
    // Elements left out entirely (they stay local and are never touched by the remote).
    skipElement?: (el: Element) => boolean
    // Send the text inside <style> elements. The phone's own CSS is large and
    // plugins do not need it; styles a plugin adds must still travel.
    styleText: boolean
    // Strip anything executable from what the remote sends (the phone side).
    sanitize: boolean
    flushDelayMs: number
    // Shadow roots to mirror (plugin frames). Without it shadow roots are
    // not sent, as before; ones the remote sends are always applied.
    shadowOf?: (el: Element) => ShadowRoot | null
    // Called for each shadow root this side starts to mirror, for listeners
    // that events which stay inside a shadow tree (scroll, change) need.
    onShadowRoot?: (root: ShadowRoot) => void
}

// The class uses no module-level names: its source is also run inside V3
// plugin frames in the core (see frameMirror.ts).
export class DomMirror {
    private readonly HTML_NS = 'http://www.w3.org/1999/xhtml'
    private readonly FIXED_IDS: readonly string[] = ['html', 'head', 'body']
    private readonly UNSAFE_TAGS = new Set(['script', 'iframe', 'object', 'embed', 'frame', 'frameset', 'base', 'meta'])
    readonly doc: Document
    private opts: DomMirrorOptions
    private idOf = new WeakMap<Node, string>()
    readonly nodeOf = new Map<string, Node>()
    // Local ids -> seq of the batch that first carried them to the remote.
    private firstSent = new Map<string, number>()
    private nextId = 1
    private seq = 0
    private remoteAck = 0
    private dirtyChildren = new Set<Node>()
    private dirtyAttrs = new Map<Node, Set<string>>()
    private dirtyText = new Set<Node>()
    private removed = new Set<Node>()
    private observer: MutationObserver
    // host -> its mirrored shadow root (either side), and roots observed.
    private rootOf = new WeakMap<Node, ShadowRoot>()
    private observedRoots = new WeakSet<Node>()
    private pendingShadow = new Set<Element>()
    private flushTimer: ReturnType<typeof setTimeout> | null = null
    private started = false
    // Attributes the remote added to our own elements, with the value it set.
    private remoteAttrs = new Map<Element, Map<string, string>>()

    constructor(opts: DomMirrorOptions) {
        this.opts = opts
        this.doc = opts.doc
        this.observer = new MutationObserver((records) => this.collect(records))
        this.bindFixed()
    }

    private bindFixed() {
        const d = this.doc
        const fixed: [string, Node | null][] = [['html', d.documentElement], ['head', d.head], ['body', d.body]]
        for (const [id, node] of fixed) {
            if (!node) continue
            this.idOf.set(node, id)
            this.nodeOf.set(id, node)
        }
    }

    start() {
        if (this.started) return
        this.started = true
        this.observer.observe(this.doc.documentElement, {
            childList: true,
            attributes: true,
            characterData: true,
            subtree: true,
        })
    }

    getId(node: Node): string | undefined {
        return this.idOf.get(node)
    }

    // On a side that only applies: also send what the user changes in here.
    watch(root: Node) {
        this.observer.observe(root, { childList: true, attributes: true, characterData: true, subtree: true })
    }

    // A caret position the other side can find: [text id, offset], or
    // [element id, id of the child after it].
    pointOf(node: Node, offset: number): [string, number | string | null] | null {
        const id = this.idOf.get(node)
        if (!id) return null
        if (node.nodeType === Node.TEXT_NODE) return [id, offset]
        for (let n: Node | null = node.childNodes[offset] ?? null; n; n = n.nextSibling) {
            const next = this.idOf.get(n)
            if (next) return [id, next]
        }
        return [id, null]
    }

    pointAt(point: unknown): { node: Node; offset: number } | null {
        if (!Array.isArray(point)) return null
        const node = this.nodeOf.get(point[0])
        if (!node) return null
        if (node.nodeType === Node.TEXT_NODE) {
            return { node, offset: Math.min(Number(point[1]) || 0, (node as Text).data.length) }
        }
        const next = typeof point[1] === 'string' ? this.nodeOf.get(point[1]) : undefined
        const at = next ? Array.prototype.indexOf.call(node.childNodes, next) : -1
        return { node, offset: at < 0 ? node.childNodes.length : at }
    }

    // Nodes the remote made count as this side's own from now on.
    adoptRemote() {
        for (const [id, node] of Array.from(this.nodeOf)) {
            if (this.isLocal(id) || this.FIXED_IDS.includes(id)) continue
            this.nodeOf.delete(id)
            this.idOf.delete(node)
        }
    }

    private isLocal(id: string) {
        return id.startsWith(this.opts.prefix)
    }

    // Shadow roots have no parentNode; step to their host.
    private parentOf(node: Node): Node | null {
        return node.parentNode ?? (node.nodeType === 11 ? ((node as ShadowRoot).host ?? null) : null)
    }

    private observeRoot(root: ShadowRoot) {
        if (this.observedRoots.has(root)) return
        this.observedRoots.add(root)
        // A side that only applies (never started) does not watch its own changes.
        if (this.started) {
            this.observer.observe(root, { childList: true, attributes: true, characterData: true, subtree: true })
        }
        try { this.opts.onShadowRoot?.(root) } catch {}
    }

    // The plugin attached a shadow root to an element the remote may already have.
    shadowAttached(host: Element) {
        if (!this.opts.shadowOf || !this.idOf.has(host)) return
        this.pendingShadow.add(host)
        this.scheduleFlush()
    }

    private serShadow(el: Element): SShadow | null {
        const root = this.opts.shadowOf?.(el) ?? null
        if (!root) return null
        let id = this.idOf.get(root)
        if (id === undefined) {
            id = `${this.opts.prefix}${this.nextId++}`
            this.idOf.set(root, id)
            this.nodeOf.set(id, root)
        }
        this.rootOf.set(el, root)
        this.newIds.push(id)
        this.observeRoot(root)
        const c: SNode[] = []
        root.childNodes.forEach((n) => {
            const s = this.ser(n)
            if (s) c.push(s)
        })
        return { i: id, c }
    }

    private skipped(node: Node): boolean {
        if (node.nodeType === Node.ELEMENT_NODE) {
            return !!this.opts.skipElement?.(node as Element)
        }
        return node.nodeType !== Node.TEXT_NODE
    }

    // ---- local changes -> remote ----

    private collect(records: MutationRecord[]) {
        for (const rec of records) {
            const target = rec.target
            if (!this.idOf.has(target)) continue
            if (rec.type === 'childList') {
                this.dirtyChildren.add(target)
                rec.removedNodes.forEach((n) => this.removed.add(n))
            } else if (rec.type === 'attributes') {
                const name = rec.attributeName
                if (!name || this.opts.skipAttr?.(name)) continue
                let set = this.dirtyAttrs.get(target)
                if (!set) this.dirtyAttrs.set(target, (set = new Set()))
                set.add(name)
            } else if (rec.type === 'characterData') {
                this.dirtyText.add(target)
            }
        }
        if (this.dirtyChildren.size || this.dirtyAttrs.size || this.dirtyText.size) this.scheduleFlush()
    }

    private scheduleFlush() {
        if (this.flushTimer !== null) return
        this.flushTimer = setTimeout(() => {
            this.flushTimer = null
            this.flush()
        }, this.opts.flushDelayMs)
    }

    private newIds: string[] = []

    private ser(node: Node): SNode | null {
        if (this.skipped(node)) return null
        const known = this.idOf.get(node)
        if (known !== undefined && (!this.isLocal(known) || this.firstSent.has(known) || this.newIds.includes(known))) {
            return { r: known }
        }
        const id = known ?? `${this.opts.prefix}${this.nextId++}`
        if (known === undefined) {
            this.idOf.set(node, id)
            this.nodeOf.set(id, node)
        }
        if (this.isLocal(id)) this.newIds.push(id)
        if (node.nodeType === Node.TEXT_NODE) {
            const parent = node.parentNode as Element | null
            const inStyle = parent?.nodeName === 'STYLE'
            return { i: id, x: inStyle && !this.opts.styleText ? '' : (node as Text).data }
        }
        const el = node as Element
        const out: { i: string; n: string; ns?: string; a?: Record<string, string>; c?: SNode[]; s?: SShadow } = {
            i: id,
            n: el.localName,
        }
        if (el.namespaceURI && el.namespaceURI !== this.HTML_NS) out.ns = el.namespaceURI
        const attrs: Record<string, string> = {}
        let hasAttrs = false
        for (const a of Array.from(el.attributes)) {
            if (this.opts.skipAttr?.(a.name)) continue
            attrs[a.name] = a.value
            hasAttrs = true
        }
        if (hasAttrs) out.a = attrs
        const kids: SNode[] = []
        el.childNodes.forEach((c) => {
            const s = this.ser(c)
            if (s) kids.push(s)
        })
        if (kids.length) out.c = kids
        const shadow = this.serShadow(el)
        if (shadow) out.s = shadow
        return out
    }

    private depth(node: Node) {
        let d = 0
        for (let p = this.parentOf(node); p; p = this.parentOf(p)) d++
        return d
    }

    flush(): DomBatch | null {
        if (this.flushTimer !== null) {
            clearTimeout(this.flushTimer)
            this.flushTimer = null
        }
        this.collect(this.observer.takeRecords())
        if (this.flushTimer !== null) {
            clearTimeout(this.flushTimer)
            this.flushTimer = null
        }
        if (!this.dirtyChildren.size && !this.dirtyAttrs.size && !this.dirtyText.size && !this.pendingShadow.size) {
            this.forgetRemoved()
            return null
        }
        this.newIds = []
        const ch: DomBatch['ch'] = []
        const targets = [...this.dirtyChildren].filter((t) => t.isConnected && this.idOf.has(t))
        targets.sort((a, b) => this.depth(a) - this.depth(b))
        for (const t of targets) {
            const c: SNode[] = []
            t.childNodes.forEach((n) => {
                const s = this.ser(n)
                if (s) c.push(s)
            })
            ch.push({ i: this.idOf.get(t)!, c })
        }
        const sr: NonNullable<DomBatch['sr']> = []
        for (const host of this.pendingShadow) {
            const id = this.idOf.get(host)
            // A host sent whole in this batch already carries its root.
            if (!id || !host.isConnected || this.newIds.includes(id)) continue
            if (this.isLocal(id) && !this.firstSent.has(id)) continue
            const root = this.opts.shadowOf?.(host)
            if (!root || this.idOf.has(root)) continue
            const shadow = this.serShadow(host)
            if (shadow) sr.push({ i: id, s: shadow })
        }
        this.pendingShadow.clear()
        const at: DomBatch['at'] = []
        for (const [node, names] of this.dirtyAttrs) {
            const id = this.idOf.get(node)
            if (!id || !node.isConnected) continue
            const el = node as Element
            const a: Record<string, string | null> = {}
            for (const name of names) a[name] = el.getAttribute(name)
            at.push({ i: id, a })
        }
        const tx: DomBatch['tx'] = []
        for (const node of this.dirtyText) {
            const id = this.idOf.get(node)
            if (!id || !node.isConnected) continue
            const parent = node.parentNode as Element | null
            if (parent?.nodeName === 'STYLE' && !this.opts.styleText) continue
            tx.push({ i: id, x: (node as Text).data })
        }
        this.dirtyChildren.clear()
        this.dirtyAttrs.clear()
        this.dirtyText.clear()
        this.forgetRemoved()
        if (!ch.length && !at.length && !tx.length && !sr.length) return null
        const batch: DomBatch = { seq: ++this.seq, ack: this.remoteAck }
        if (ch.length) batch.ch = ch
        if (at.length) batch.at = at
        if (tx.length) batch.tx = tx
        if (sr.length) batch.sr = sr
        for (const id of this.newIds) this.firstSent.set(id, batch.seq)
        this.newIds = []
        this.opts.send(batch)
        return batch
    }

    private forgetRemoved() {
        for (const n of this.removed) {
            if (!n.isConnected) this.forget(n)
        }
        this.removed.clear()
    }

    private forget(node: Node) {
        const id = this.idOf.get(node)
        if (id !== undefined && !this.FIXED_IDS.includes(id)) {
            this.idOf.delete(node)
            if (this.nodeOf.get(id) === node) this.nodeOf.delete(id)
            this.firstSent.delete(id)
        }
        this.remoteAttrs.delete(node as Element)
        node.childNodes.forEach((c) => this.forget(c))
        const root = this.rootOf.get(node)
        if (root) this.forget(root)
    }

    // Full picture of this document for a remote that knows nothing yet.
    snapshot(): DomBatch {
        this.observer.takeRecords()
        this.dirtyChildren.clear()
        this.dirtyAttrs.clear()
        this.dirtyText.clear()
        this.removed.clear()
        this.pendingShadow.clear()
        this.newIds = []
        const d = this.doc
        const ch: NonNullable<DomBatch['ch']> = []
        for (const id of ['head', 'body'] as const) {
            const el = this.nodeOf.get(id)
            if (!el) continue
            const c: SNode[] = []
            el.childNodes.forEach((n) => {
                const s = this.ser(n)
                if (s) c.push(s)
            })
            ch.push({ i: id, c })
        }
        const at: NonNullable<DomBatch['at']> = []
        for (const [id, el] of [['html', d.documentElement], ['head', d.head], ['body', d.body]] as const) {
            if (!el) continue
            const a: Record<string, string> = {}
            for (const attr of Array.from(el.attributes)) {
                if (!this.opts.skipAttr?.(attr.name)) a[attr.name] = attr.value
            }
            at.push({ i: id, a })
        }
        const batch: DomBatch = { seq: ++this.seq, ack: this.remoteAck, snap: true, ch, at }
        for (const id of this.newIds) this.firstSent.set(id, batch.seq)
        this.newIds = []
        return batch
    }

    // A new remote session: what the old one put here is removed (the new one
    // sends again whatever still exists), and our own nodes count as unsent.
    resetForNewRemote() {
        this.observer.takeRecords()
        // So do attributes it added to our elements: plugins mark what they
        // already watch, and would not watch the new session's copy.
        for (const [el, attrs] of this.remoteAttrs) {
            for (const [name, value] of attrs) {
                if (el.getAttribute(name) === value) el.removeAttribute(name)
            }
        }
        this.remoteAttrs.clear()
        for (const [id, node] of Array.from(this.nodeOf)) {
            if (this.FIXED_IDS.includes(id) || this.isLocal(id)) continue
            const parentId = node.parentNode ? this.idOf.get(node.parentNode) : undefined
            const parentIsRemote = parentId !== undefined && !this.isLocal(parentId) && !this.FIXED_IDS.includes(parentId)
            if (!parentIsRemote && node.parentNode) node.parentNode.removeChild(node)
        }
        for (const [id, node] of Array.from(this.nodeOf)) {
            if (this.FIXED_IDS.includes(id)) continue
            if (!this.isLocal(id) || !node.isConnected) {
                this.nodeOf.delete(id)
                this.idOf.delete(node)
            }
        }
        this.observer.takeRecords()
        this.firstSent.clear()
        this.remoteAck = 0
        this.dirtyChildren.clear()
        this.dirtyAttrs.clear()
        this.dirtyText.clear()
        this.removed.clear()
    }

    // ---- remote changes -> local ----

    applyRemote(batch: DomBatch) {
        // Local changes made so far are captured first, so the records taken
        // after applying belong only to the remote's changes.
        this.collect(this.observer.takeRecords())
        const removedNow: Node[] = []
        try {
            if (batch.snap) this.dropRemoteChildren(removedNow)
            for (const entry of batch.ch ?? []) {
                const target = this.nodeOf.get(entry.i)
                if (!target || !target.isConnected) continue
                this.applyChildren(target, entry.c, batch.ack, removedNow)
            }
            for (const entry of batch.at ?? []) {
                const el = this.nodeOf.get(entry.i) as Element | undefined
                if (!el || el.nodeType !== Node.ELEMENT_NODE) continue
                const ours = this.isLocal(entry.i) || this.FIXED_IDS.includes(entry.i)
                for (const [name, value] of Object.entries(entry.a)) {
                    if (ours) this.noteRemoteAttr(el, name, value)
                    this.setAttr(el, name, value)
                }
            }
            for (const entry of batch.tx ?? []) {
                const t = this.nodeOf.get(entry.i)
                if (t && t.nodeType === Node.TEXT_NODE) (t as Text).data = entry.x
            }
            for (const entry of batch.sr ?? []) {
                const host = this.nodeOf.get(entry.i) as Element | undefined
                if (host && host.nodeType === Node.ELEMENT_NODE) this.buildShadow(host, entry.s, removedNow)
            }
        } finally {
            this.observer.takeRecords()
            this.remoteAck = Math.max(this.remoteAck, batch.seq)
            for (const n of removedNow) {
                if (!n.isConnected) this.forget(n)
            }
        }
        if (batch.snap && this.started) {
            // The remote has none of our nodes yet: send them.
            for (const id of ['head', 'body']) {
                const n = this.nodeOf.get(id)
                if (n) this.dirtyChildren.add(n)
            }
            this.scheduleFlush()
        }
    }

    // A snapshot replaces everything the previous remote session had put here.
    private dropRemoteChildren(removedNow: Node[]) {
        for (const id of ['head', 'body']) {
            const parent = this.nodeOf.get(id)
            if (!parent) continue
            for (const child of Array.from(parent.childNodes)) {
                const cid = this.idOf.get(child)
                if (cid !== undefined && !this.isLocal(cid)) {
                    parent.removeChild(child)
                    removedNow.push(child)
                }
            }
        }
    }

    private noteRemoteAttr(el: Element, name: string, value: string | null) {
        let attrs = this.remoteAttrs.get(el)
        if (value === null) {
            attrs?.delete(name)
            return
        }
        // One we had before the remote changed it stays ours.
        if (!attrs?.has(name) && el.hasAttribute(name)) return
        if (!attrs) this.remoteAttrs.set(el, (attrs = new Map()))
        attrs.set(name, value)
    }

    private setAttr(el: Element, name: string, value: string | null) {
        if (value === null) {
            el.removeAttribute(name)
            return
        }
        if (this.opts.sanitize) {
            const lower = name.toLowerCase()
            if (lower.startsWith('on')) return
            if ((lower === 'href' || lower === 'src' || lower === 'xlink:href' || lower === 'action' || lower === 'formaction') &&
                /^\s*javascript:/i.test(value)) return
        }
        // Writing the same value again still wakes observers: a plugin watching a
        // <details> would take our echo of its click for a second one.
        if (el.getAttribute(name) === value) return
        try {
            el.setAttribute(name, value)
        } catch {
            // invalid attribute name
        }
    }

    private build(s: SNode): Node | null {
        if ('r' in s) return this.nodeOf.get(s.r) ?? null
        const existing = this.nodeOf.get(s.i)
        if ('x' in s) {
            if (existing && existing.nodeType === Node.TEXT_NODE) {
                if ((existing as Text).data !== s.x) (existing as Text).data = s.x
                return existing
            }
            const t = this.doc.createTextNode(s.x)
            this.idOf.set(t, s.i)
            this.nodeOf.set(s.i, t)
            return t
        }
        if (this.opts.sanitize && this.UNSAFE_TAGS.has(s.n.toLowerCase())) return null
        let el: Element
        if (existing && existing.nodeType === Node.ELEMENT_NODE && (existing as Element).localName === s.n) {
            el = existing as Element
        } else {
            try {
                el = s.ns ? this.doc.createElementNS(s.ns, s.n) : this.doc.createElement(s.n)
            } catch {
                return null
            }
            this.idOf.set(el, s.i)
            this.nodeOf.set(s.i, el)
        }
        for (const [name, value] of Object.entries(s.a ?? {})) this.setAttr(el, name, value)
        if (s.c) this.applyChildren(el, s.c, Infinity, [])
        if (s.s) this.buildShadow(el, s.s, [])
        return el
    }

    private buildShadow(host: Element, s: SShadow, removedNow: Node[]) {
        let root = this.rootOf.get(host) ?? null
        if (!root) {
            try {
                root = host.shadowRoot ?? host.attachShadow({ mode: 'open' })
            } catch {
                return // elements that cannot host a shadow root
            }
            this.rootOf.set(host, root)
            this.observeRoot(root)
        }
        const old = this.idOf.get(root)
        if (old !== undefined && old !== s.i && this.nodeOf.get(old) === root) this.nodeOf.delete(old)
        this.idOf.set(root, s.i)
        this.nodeOf.set(s.i, root)
        this.applyChildren(root, s.c, Infinity, removedNow)
    }

    // Make target's children match the remote's list. Kept in place: nodes this
    // side never sent (comments, skipped elements, ones not flushed yet) and
    // local nodes the remote had not seen when it made the list.
    private applyChildren(target: Node, list: SNode[], ack: number, removedNow: Node[]) {
        const desired: Node[] = []
        for (const s of list) {
            const n = this.build(s)
            // Removed here since our last batch, so the remote could not know
            // when it made the list. Putting it back would leave a dead copy,
            // such as a closed dialog over the whole page.
            if (n && this.removed.has(n) && !n.isConnected) continue
            if (n && n !== target && !n.contains(target)) desired.push(n)
        }
        const desiredSet = new Set(desired)
        const current = Array.from(target.childNodes)
        const keep = (n: Node) => {
            if (desiredSet.has(n)) return false
            const id = this.idOf.get(n)
            if (id === undefined) return true
            if (!this.isLocal(id)) return false
            const sent = this.firstSent.get(id)
            return sent === undefined || sent > ack
        }
        const final: Node[] = []
        const kept = current.filter(keep)
        if (kept.length === 0) {
            final.push(...desired)
        } else {
            // Each kept node goes back before the first later sibling that survives.
            const placed = new Set<Node>()
            const beforeMap = new Map<Node, Node[]>()
            const tail: Node[] = []
            for (const k of kept) {
                let anchor: Node | null = null
                for (let s = k.nextSibling; s; s = s.nextSibling) {
                    if (desiredSet.has(s)) { anchor = s; break }
                }
                if (anchor) {
                    const arr = beforeMap.get(anchor) ?? []
                    arr.push(k)
                    beforeMap.set(anchor, arr)
                } else {
                    tail.push(k)
                }
            }
            for (const d of desired) {
                for (const k of beforeMap.get(d) ?? []) {
                    if (!placed.has(k)) { final.push(k); placed.add(k) }
                }
                final.push(d)
            }
            for (const k of tail) if (!placed.has(k)) final.push(k)
        }
        const finalSet = new Set(final)
        for (const n of current) {
            if (!finalSet.has(n)) {
                target.removeChild(n)
                removedNow.push(n)
            }
        }
        let cursor: Node | null = target.firstChild
        for (const n of final) {
            if (n === cursor) {
                cursor = cursor.nextSibling
                continue
            }
            target.insertBefore(n, cursor)
        }
    }
}
