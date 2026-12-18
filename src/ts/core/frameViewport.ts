// Viewport height units inside plugin windows (see pluginUiClient).
//
// With the address bar folded away, Samsung Internet (Chromium 148) resolves
// vh in a frame inside a fixed element to another value on every layout: the
// height with the bar, then the one without. A window drawn with
// min-height:100vh then flickers and uncovers the chat behind it. The frame's
// innerHeight stays right, so the units are written in terms of that.

import type { DomBatch, SNode } from 'src/ts/plugins/apiV3/domSync'

const VH = 'var(--pui-vh,1vh)'
// What is skipped comes first: strings, url(), comments, escaped names such as
// .h-\[100vh\], and preludes, where var() is not allowed.
const UNITS = /("(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|url\([^)]*\)|\/\*[\s\S]*?\*\/|\\[^\s][^\s\\{,]*|@(?:media|container|supports|import|custom-media)[^{;]*)|(^|[^\w#.-])([+-]?(?:\d+\.?\d*|\.\d+))[sld]?v(h|min|max)(?![\w-])/gi

export function fixViewportUnits(css: string): string {
    if (!/\dv(h|min|max)|\d[sld]v(h|min|max)/i.test(css)) return css
    return css.replace(UNITS, (whole, skip, before, n, unit) => {
        if (skip !== undefined) return whole
        const kind = unit.toLowerCase()
        const base = kind === 'h' ? VH : `${kind}(1vw,${VH})`
        return `${before}calc(${base}*${n})`
    })
}

function fixNode(node: SNode, inStyle: boolean) {
    if ('r' in node) return
    if ('x' in node) {
        if (inStyle) node.x = fixViewportUnits(node.x)
        return
    }
    if (node.a?.style) node.a.style = fixViewportUnits(node.a.style)
    const style = node.n.toLowerCase() === 'style'
    for (const c of node.c ?? []) fixNode(c, style)
    for (const c of node.s?.c ?? []) fixNode(c, false)
}

const isStyle = (node: Node | null | undefined) => node?.nodeName.toLowerCase() === 'style'

// Rewrites the styles of a batch from the plugin's frame before it is applied.
export function fixBatchUnits(batch: DomBatch, nodeOf: Map<string, Node>) {
    for (const e of batch.ch ?? []) {
        const style = isStyle(nodeOf.get(e.i))
        for (const c of e.c) fixNode(c, style)
    }
    for (const e of batch.at ?? []) if (e.a.style) e.a.style = fixViewportUnits(e.a.style)
    for (const e of batch.tx ?? []) if (isStyle(nodeOf.get(e.i)?.parentNode)) e.x = fixViewportUnits(e.x)
    for (const e of batch.sr ?? []) for (const c of e.s.c) fixNode(c, false)
}

// Keeps --pui-vh in the frame at 1% of its height.
export function watchFrameHeight(doc: Document) {
    const win = doc.defaultView
    if (!win) return
    // A node the mirror does not know, so nothing from the core replaces it.
    const el = doc.createElement('style')
    const update = () => { el.textContent = `:root{--pui-vh:${win.innerHeight / 100}px}` }
    update()
    doc.head.appendChild(el)
    win.addEventListener('resize', update)
}
