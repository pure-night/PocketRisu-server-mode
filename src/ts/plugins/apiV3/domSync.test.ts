import { expect, test } from 'vitest'
import { DomMirror, type DomBatch } from './domSync'

function pair() {
    const srcDoc = document.implementation.createHTMLDocument('')
    const dstDoc = document.implementation.createHTMLDocument('')
    const sent: DomBatch[] = []
    const roots = new WeakMap<Element, ShadowRoot>()
    const src = new DomMirror({
        doc: srcDoc,
        prefix: 'f',
        send: (b) => sent.push(b),
        styleText: true,
        sanitize: false,
        flushDelayMs: 0,
        shadowOf: (el) => roots.get(el) ?? el.shadowRoot ?? null,
    })
    const dst = new DomMirror({ doc: dstDoc, prefix: 'q', send: () => {}, styleText: true, sanitize: true, flushDelayMs: 0 })
    src.start()
    const attach = (el: Element, mode: ShadowRootMode) => {
        const root = el.attachShadow({ mode })
        roots.set(el, root)
        src.shadowAttached(el)
        return root
    }
    const sync = () => {
        src.flush()
        for (const b of sent.splice(0)) dst.applyRemote(b)
    }
    return { srcDoc, dstDoc, src, dst, attach, sync }
}

test('a shadow root attached before the host is added travels with it', () => {
    const { srcDoc, dstDoc, src, dst, attach, sync } = pair()
    const host = srcDoc.createElement('div')
    const root = attach(host, 'open')
    root.innerHTML = '<style>.a{color:red}</style><button class="a">go</button>'
    srcDoc.body.append(host)
    sync()
    const phoneHost = dstDoc.body.firstElementChild!
    expect(phoneHost.shadowRoot?.querySelector('button')?.textContent).toBe('go')
    expect(phoneHost.shadowRoot?.querySelector('style')?.textContent).toContain('color')
    // The same id names the button on both sides.
    const btn = root.querySelector('button')!
    expect(dst.nodeOf.get(src.getId(btn)!)).toBe(phoneHost.shadowRoot!.querySelector('button'))
})

test('changes inside a shadow root and a root attached later reach the remote', () => {
    const { srcDoc, dstDoc, attach, sync } = pair()
    const host = srcDoc.createElement('div')
    srcDoc.body.append(host)
    sync()
    const root = attach(host, 'closed')
    root.innerHTML = '<p>one</p>'
    sync()
    const phoneRoot = dstDoc.body.firstElementChild!.shadowRoot!
    expect(phoneRoot.textContent).toBe('one')
    root.querySelector('p')!.textContent = 'two'
    root.append(srcDoc.createElement('canvas'))
    sync()
    expect(phoneRoot.querySelector('p')?.textContent).toBe('two')
    expect(phoneRoot.querySelector('canvas')).not.toBeNull()
})

test('without shadowOf, shadow roots are not sent (as before)', () => {
    const srcDoc = document.implementation.createHTMLDocument('')
    const sent: DomBatch[] = []
    const src = new DomMirror({ doc: srcDoc, prefix: 's', send: (b) => sent.push(b), styleText: true, sanitize: false, flushDelayMs: 0 })
    src.start()
    const host = srcDoc.createElement('div')
    host.attachShadow({ mode: 'open' }).innerHTML = '<b>x</b>'
    srcDoc.body.append(host)
    src.flush()
    expect(JSON.stringify(sent)).not.toContain('"s":')
})
