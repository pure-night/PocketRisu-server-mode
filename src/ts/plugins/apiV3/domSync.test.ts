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

test('a new remote session takes away the attributes the old one added to our elements', () => {
    const phoneDoc = document.implementation.createHTMLDocument('')
    const coreDoc = document.implementation.createHTMLDocument('')
    const toCore: DomBatch[] = []
    const toPhone: DomBatch[] = []
    const phone = new DomMirror({ doc: phoneDoc, prefix: 'p', send: (b) => toCore.push(b), styleText: true, sanitize: true, flushDelayMs: 0 })
    const core = new DomMirror({ doc: coreDoc, prefix: 's', send: (b) => toPhone.push(b), styleText: true, sanitize: false, flushDelayMs: 0 })
    phone.start()
    core.start()
    phoneDoc.body.innerHTML = '<div class="chat" title="mine"></div>'
    core.applyRemote(phone.snapshot())
    const coreChat = coreDoc.body.querySelector('.chat')!
    // A plugin marks the element it watches and changes one we already had.
    coreChat.setAttribute('x-watched', '1')
    coreChat.setAttribute('title', 'plugin')
    coreDoc.body.setAttribute('x-body-mark', '1')
    core.flush()
    for (const b of toPhone.splice(0)) phone.applyRemote(b)
    const chat = phoneDoc.body.querySelector('.chat')!
    expect(chat.getAttribute('x-watched')).toBe('1')
    expect(phoneDoc.body.getAttribute('x-body-mark')).toBe('1')

    phone.resetForNewRemote()
    expect(chat.hasAttribute('x-watched')).toBe(false)
    expect(phoneDoc.body.hasAttribute('x-body-mark')).toBe(false)
    expect(chat.getAttribute('title')).toBe('plugin')
    expect(JSON.stringify(phone.snapshot())).not.toContain('x-watched')
})

// Both directions: the app's page and the core's copy of it.
function linked() {
    const doc = document.implementation.createHTMLDocument('')
    const copy = document.implementation.createHTMLDocument('')
    const toCopy: DomBatch[] = []
    const toPage: DomBatch[] = []
    const opts = { styleText: true, sanitize: false, flushDelayMs: 60_000 }
    const page = new DomMirror({ ...opts, doc, prefix: 'p', send: (b) => toCopy.push(b) })
    const core = new DomMirror({ ...opts, doc: copy, prefix: 'c', send: (b) => toPage.push(b) })
    page.start()
    core.start()
    const pageToCore = () => { page.flush(); for (const b of toCopy.splice(0)) core.applyRemote(b) }
    const coreToPage = () => { core.flush(); for (const b of toPage.splice(0)) page.applyRemote(b) }
    return { doc, copy, pageToCore, coreToPage }
}

test('a dialog the app just closed is not put back by a plugin change made before the core knew', () => {
    const { doc, copy, pageToCore, coreToPage } = linked()
    const dialog = doc.createElement('section')
    dialog.textContent = 'allow?'
    doc.body.append(dialog)
    pageToCore()
    expect(copy.querySelector('section')).not.toBeNull()

    copy.body.append(copy.createElement('aside'))
    dialog.remove()
    coreToPage()
    expect(doc.querySelector('aside')).not.toBeNull()
    expect(doc.querySelector('section')).toBeNull()

    pageToCore()
    expect(copy.querySelector('section')).toBeNull()
    expect(copy.querySelector('aside')).not.toBeNull()
})

test('an element a plugin just removed is not put back by a page change made before the page knew', () => {
    const { doc, copy, pageToCore, coreToPage } = linked()
    const panel = copy.createElement('aside')
    copy.body.append(panel)
    coreToPage()
    expect(doc.querySelector('aside')).not.toBeNull()

    doc.body.append(doc.createElement('section'))
    panel.remove()
    pageToCore()
    expect(copy.querySelector('section')).not.toBeNull()
    expect(copy.querySelector('aside')).toBeNull()

    coreToPage()
    expect(doc.querySelector('aside')).toBeNull()
})

test('an element the app moved is still placed by the remote list', () => {
    const { doc, copy, pageToCore, coreToPage } = linked()
    const item = doc.createElement('section')
    const box = doc.createElement('main')
    doc.body.append(item, box)
    pageToCore()

    copy.body.append(copy.createElement('aside'))
    box.append(item)
    coreToPage()
    pageToCore()
    coreToPage()
    expect(doc.querySelectorAll('section').length).toBe(1)
    expect(copy.querySelectorAll('section').length).toBe(1)
})

test('an attribute the remote sends with the value we already have wakes no observer', async () => {
    const doc = document.implementation.createHTMLDocument('')
    const mirror = new DomMirror({ doc, prefix: 's', send: () => {}, styleText: true, sanitize: false, flushDelayMs: 1 })
    mirror.start()
    doc.body.innerHTML = '<details><summary>x</summary></details>'
    mirror.flush()
    const details = doc.querySelector('details')!
    const id = mirror.getId(details)!
    const seen: string[] = []
    const observer = new MutationObserver((records) => records.forEach((r) => seen.push(r.attributeName!)))
    observer.observe(details, { attributes: true })

    // The relayed click opened it here; the other side then reports the same.
    details.setAttribute('open', '')
    mirror.applyRemote({ seq: 1, ack: 0, at: [{ i: id, a: { open: '' } }] } as any)
    await new Promise((r) => setTimeout(r, 20))
    expect(seen).toEqual(['open'])

    mirror.applyRemote({ seq: 2, ack: 0, at: [{ i: id, a: { open: null } }] } as any)
    await new Promise((r) => setTimeout(r, 20))
    expect(seen).toEqual(['open', 'open'])
    expect(details.hasAttribute('open')).toBe(false)
    observer.disconnect()
})
