import { afterEach, describe, expect, test, vi } from 'vitest'
import { runInNewContext } from 'node:vm'
import { frameMirrorScript } from './frameMirror'

type GuestWin = Window & typeof globalThis

// The test DOM has neither of these.
class TestDataTransfer {
    files: File[] = []
    items = { add: (f: File) => { this.files.push(f) } }
    get types() { return this.files.length ? ['Files'] : [] }
}
const dragEventOf = (win: GuestWin) => class extends win.MouseEvent {
    dataTransfer: unknown
    constructor(type: string, init: any) {
        super(type, init)
        this.dataTransfer = init.dataTransfer
    }
}

const cleanups: (() => void)[] = []
afterEach(() => {
    while (cleanups.length) cleanups.pop()!()
})

function collectIds(nodes: { i?: string; a?: { id?: string }; c?: unknown[] }[] | undefined, map: Map<string, string>) {
    for (const node of nodes ?? []) {
        if (node.a?.id && node.i) map.set(node.a.id, node.i)
        if (node.c) collectIds(node.c as typeof nodes, map)
    }
}

async function mountGuest(html: string) {
    const iframe = document.createElement('iframe')
    document.body.appendChild(iframe)
    const win = iframe.contentWindow as unknown as GuestWin
    const doc = iframe.contentDocument!
    doc.body.innerHTML = html

    // Real Chromium without allow-forms silently drops requestSubmit() without throwing or firing submit.
    win.HTMLFormElement.prototype.requestSubmit = () => {}

    const posted: { type?: string; json?: string }[] = []
    const postSpy = vi.spyOn(win.parent, 'postMessage').mockImplementation((msg: unknown) => {
        posted.push(msg as { type?: string; json?: string })
    })
    const intervals: ReturnType<typeof setInterval>[] = []
    const timeouts: ReturnType<typeof setTimeout>[] = []

    runInNewContext(frameMirrorScript(null), {
        window: win,
        document: doc,
        navigator: win.navigator,
        URL: { createObjectURL: () => 'blob:test', revokeObjectURL: () => {} },
        MutationObserver: win.MutationObserver,
        EventTarget: win.EventTarget,
        Document: win.Document,
        ShadowRoot: win.ShadowRoot,
        Node: win.Node,
        Element: win.Element,
        HTMLElement: win.HTMLElement,
        HTMLAnchorElement: win.HTMLAnchorElement,
        HTMLButtonElement: win.HTMLButtonElement,
        HTMLInputElement: win.HTMLInputElement,
        HTMLTextAreaElement: win.HTMLTextAreaElement,
        HTMLFormElement: win.HTMLFormElement,
        Event: win.Event,
        MouseEvent: win.MouseEvent,
        PointerEvent: win.PointerEvent,
        KeyboardEvent: win.KeyboardEvent,
        SubmitEvent: win.SubmitEvent,
        Blob: win.Blob,
        File: win.File,
        FileReader: win.FileReader,
        DataTransfer: TestDataTransfer,
        DragEvent: dragEventOf(win),
        ArrayBuffer,
        setTimeout: (fn: () => void, ms?: number) => {
            const id = setTimeout(fn, ms)
            timeouts.push(id)
            return id
        },
        clearTimeout,
        setInterval: (fn: () => void, ms?: number) => {
            const id = setInterval(fn, ms)
            intervals.push(id)
            return id
        },
        clearInterval,
    })

    const sendIn = (msg: Record<string, unknown>) => {
        win.dispatchEvent(new win.MessageEvent('message', {
            data: { type: 'PUI_FRAME_IN', ...msg },
            source: win.parent,
        }))
    }
    sendIn({ kind: 'open' })
    await new Promise<void>((r) => setTimeout(r, 0))

    const ids = new Map<string, string>()
    for (const msg of posted) {
        if (msg.type !== 'PUI_FRAME' || !msg.json) continue
        const parsed = JSON.parse(msg.json)
        if (parsed.kind === 'batch') {
            for (const entry of parsed.batch?.ch ?? []) collectIds(entry.c, ids)
        }
    }

    const cleanup = () => {
        sendIn({ kind: 'close' })
        for (const id of intervals) clearInterval(id)
        for (const id of timeouts) clearTimeout(id)
        postSpy.mockRestore()
        iframe.remove()
    }
    cleanups.push(cleanup)

    return {
        win,
        doc,
        idOf: (domId: string) => {
            const id = ids.get(domId)
            if (!id) throw new Error(`Missing mirror id for #${domId}`)
            return id
        },
        sendEv: (ev: Record<string, unknown>) => sendIn({ kind: 'ev', ...ev }),
        sendIn,
    }
}

test('dropped files reach a drop area that took dragover, and no other element', async () => {
    const g = await mountGuest('<div id="zone"></div><div id="plain"></div>')
    const zone = g.doc.getElementById('zone')!
    const plain = g.doc.getElementById('plain')!
    const seen: string[] = []
    zone.addEventListener('dragover', (e) => e.preventDefault())
    for (const el of [zone, plain]) {
        for (const type of ['dragenter', 'dragleave', 'drop']) {
            el.addEventListener(type, (e) => seen.push(`${el.id} ${type} ${Array.from((e as DragEvent).dataTransfer!.files, f => f.name)}`))
        }
    }
    const files = [{ name: 'a.risum', type: '', lastModified: 5, data: new ArrayBuffer(3) }]
    g.sendEv({ evType: 'dragenter', target: g.idOf('zone'), fileTypes: [''] })
    g.sendIn({ kind: 'files', reqId: 'drop-1', files, drop: { target: g.idOf('zone'), x: 1, y: 2 } })
    g.sendIn({ kind: 'files', reqId: 'drop-2', files, drop: { target: g.idOf('plain') } })
    g.sendIn({ kind: 'files', reqId: 'drop-3', files, drop: { target: 'gone' } })
    expect(seen).toEqual(['zone dragenter ', 'zone drop a.risum', 'plain dragleave a.risum'])
})

describe('frameMirror form submission fallback', () => {
    test('submits once with submitter, prevents unhandled navigation, dedupes submit, and respects click cancel / disabled / type=button', async () => {
        const g = await mountGuest(`
            <form id="f1">
                <input id="in1" type="text" value="ok">
                <button id="plain" type="button">Plain</button>
                <button id="sub" type="submit"><span id="sub-span">Save</span></button>
                <button id="canceled" type="submit">Cancel</button>
                <button id="dis" type="submit" disabled>Disabled</button>
            </form>
            <button id="ext" form="f1" type="submit">Ext</button>
        `)
        const form = g.doc.getElementById('f1') as HTMLFormElement
        const sub = g.doc.getElementById('sub') as HTMLButtonElement
        const ext = g.doc.getElementById('ext') as HTMLButtonElement
        const submitters: (HTMLElement | null)[] = []
        let plainClicks = 0
        let preventedAtWindow = false

        g.doc.getElementById('plain')!.addEventListener('click', () => { plainClicks++ })
        g.doc.getElementById('canceled')!.addEventListener('click', (e) => e.preventDefault())
        form.addEventListener('submit', (e) => { submitters.push((e as SubmitEvent).submitter ?? null) })
        g.win.addEventListener('submit', (e) => { preventedAtWindow = e.defaultPrevented })

        // Child inside submit button submits once; redundant client submit is ignored; navigation is prevented.
        g.sendEv({ evType: 'click', target: g.idOf('sub-span'), button: 0, detail: 1 })
        g.sendEv({ evType: 'submit', target: g.idOf('f1'), submitter: g.idOf('sub') })
        expect(submitters).toEqual([sub])
        expect(preventedAtWindow).toBe(true)

        // External [form] submit button submits with its submitter.
        g.sendEv({ evType: 'click', target: g.idOf('ext'), button: 0, detail: 1 })
        expect(submitters).toEqual([sub, ext])

        // type=button runs click only; canceled click and disabled button do not submit.
        g.sendEv({ evType: 'click', target: g.idOf('plain'), button: 0, detail: 1 })
        g.sendEv({ evType: 'click', target: g.idOf('canceled'), button: 0, detail: 1 })
        g.sendEv({ evType: 'submit', target: g.idOf('f1'), submitter: g.idOf('canceled') })
        g.sendEv({ evType: 'click', target: g.idOf('dis'), button: 0, detail: 1 })
        expect(plainClicks).toBe(1)
        expect(submitters).toEqual([sub, ext])

        // When native requestSubmit fires submit, fallback does not dispatch a duplicate.
        form.requestSubmit = function (submitter) {
            this.dispatchEvent(new g.win.SubmitEvent('submit', { bubbles: true, cancelable: true, submitter: submitter ?? null }))
        }
        g.sendEv({ evType: 'click', target: g.idOf('sub'), button: 0, detail: 1 })
        expect(submitters).toEqual([sub, ext, sub])
    })

    test('enforces required, formnovalidate/novalidate, and mirrored tooShort/tooLong without affecting programmatic values', async () => {
        const g = await mountGuest(`
            <form id="f1">
                <input id="req" type="text" required minlength="4">
                <input id="maxed" type="text" maxlength="3">
                <button id="sub" type="submit">Save</button>
                <button id="noval" type="submit" formnovalidate>Draft</button>
            </form>
        `)
        const form = g.doc.getElementById('f1') as HTMLFormElement
        const req = g.doc.getElementById('req') as HTMLInputElement
        const maxed = g.doc.getElementById('maxed') as HTMLInputElement
        const sub = g.doc.getElementById('sub') as HTMLButtonElement
        const noval = g.doc.getElementById('noval') as HTMLButtonElement
        let invalidCount = 0
        const submits: (HTMLElement | null)[] = []

        req.addEventListener('invalid', () => { invalidCount++ })
        maxed.addEventListener('invalid', () => { invalidCount++ })
        form.addEventListener('submit', (e) => { e.preventDefault(); submits.push((e as SubmitEvent).submitter ?? null) })

        // Empty required blocks submit with 1 invalid; formnovalidate bypasses it.
        g.sendEv({ evType: 'click', target: g.idOf('sub'), button: 0, detail: 1 })
        expect(invalidCount).toBe(1)
        expect(submits).toHaveLength(0)
        g.sendEv({ evType: 'click', target: g.idOf('noval'), button: 0, detail: 1 })
        expect(submits).toEqual([noval])

        // Chromium 156 core reports valid when value is set by JS setter on minlength/maxlength.
        form.reportValidity = () => true
        req.checkValidity = () => true
        maxed.checkValidity = () => true

        // Server programmatic value "ab" remains valid.
        invalidCount = 0
        submits.length = 0
        req.value = 'ab'
        g.sendEv({ evType: 'click', target: g.idOf('sub'), button: 0, detail: 1 })
        expect(invalidCount).toBe(0)
        expect(submits).toEqual([sub])

        // Mirrored user edit "ab" (tooShort) blocks submit with invalid=1 on click and on Enter+click(detail=0).
        invalidCount = 0
        submits.length = 0
        g.sendEv({ evType: 'input', target: g.idOf('req'), value: 'ab', tooShort: true })
        g.sendEv({ evType: 'click', target: g.idOf('sub'), button: 0, detail: 1 })
        expect(invalidCount).toBe(1)
        expect(submits).toHaveLength(0)

        invalidCount = 0
        g.sendEv({ evType: 'keydown', target: g.idOf('req'), key: 'Enter', code: 'Enter' })
        g.sendEv({ evType: 'click', target: g.idOf('sub'), button: 0, detail: 0 })
        g.sendEv({ evType: 'keyup', target: g.idOf('req'), key: 'Enter', code: 'Enter' })
        expect(invalidCount).toBe(1)
        expect(submits).toHaveLength(0)

        // formnovalidate still bypasses mirrored tooShort; valid input "abcd" clears it.
        g.sendEv({ evType: 'click', target: g.idOf('noval'), button: 0, detail: 1 })
        expect(submits).toEqual([noval])

        invalidCount = 0
        submits.length = 0
        g.sendEv({ evType: 'input', target: g.idOf('req'), value: 'abcd' })
        g.sendEv({ evType: 'click', target: g.idOf('sub'), button: 0, detail: 1 })
        expect(invalidCount).toBe(0)
        expect(submits).toEqual([sub])

        // Mirrored tooLong also blocks with invalid=1; form.noValidate bypasses.
        invalidCount = 0
        submits.length = 0
        g.sendEv({ evType: 'input', target: g.idOf('maxed'), value: 'abcd', tooLong: true })
        g.sendEv({ evType: 'click', target: g.idOf('sub'), button: 0, detail: 1 })
        expect(invalidCount).toBe(1)
        expect(submits).toHaveLength(0)

        form.noValidate = true
        g.sendEv({ evType: 'click', target: g.idOf('sub'), button: 0, detail: 1 })
        expect(submits).toEqual([sub])
    })

    test('handles Enter implicit submit, Chromium keydown->click(detail=0)->keyup dedup, keydown cancel, and single/multi input rules', async () => {
        const g = await mountGuest(`
            <form id="with-btn">
                <input id="in-a" type="text" value="hello">
                <textarea id="ta">line</textarea>
                <button id="def" type="submit">Save</button>
            </form>
            <form id="one"><input id="in-one" type="text" value="1"></form>
            <form id="two"><input id="in-t1" type="text"><input id="in-t2" type="text"></form>
            <form id="img-form">
                <input id="in-img" type="text" value="pic">
                <input id="img-sub" type="image" alt="go">
                <button id="img-save" type="submit">Save</button>
            </form>
        `)
        const withBtn = g.doc.getElementById('with-btn') as HTMLFormElement
        const inA = g.doc.getElementById('in-a') as HTMLInputElement
        const def = g.doc.getElementById('def') as HTMLButtonElement
        let clicks = 0
        const withSubmits: (HTMLElement | null)[] = []
        const oneSubmits: (HTMLElement | null)[] = []
        const twoSubmits: (HTMLElement | null)[] = []

        def.addEventListener('click', () => { clicks++ })
        withBtn.addEventListener('submit', (e) => { e.preventDefault(); withSubmits.push((e as SubmitEvent).submitter ?? null) })
        g.doc.getElementById('one')!.addEventListener('submit', (e) => { e.preventDefault(); oneSubmits.push((e as SubmitEvent).submitter ?? null) })
        g.doc.getElementById('two')!.addEventListener('submit', (e) => { e.preventDefault(); twoSubmits.push((e as SubmitEvent).submitter ?? null) })

        // Chromium 156 Enter sequence with enabled default button: keydown -> click(detail=0) -> keyup submits once.
        g.sendEv({ evType: 'keydown', target: g.idOf('in-a'), key: 'Enter', code: 'Enter' })
        g.sendEv({ evType: 'click', target: g.idOf('def'), button: 0, detail: 0 })
        g.sendEv({ evType: 'keyup', target: g.idOf('in-a'), key: 'Enter', code: 'Enter' })
        expect(clicks).toBe(1)
        expect(withSubmits).toEqual([def])

        // keydown preventDefault suppresses both Enter submit and Chromium's follow-up click(detail=0).
        const cancel = (e: KeyboardEvent) => { if (e.key === 'Enter') e.preventDefault() }
        inA.addEventListener('keydown', cancel)
        clicks = 0
        withSubmits.length = 0
        g.sendEv({ evType: 'keydown', target: g.idOf('in-a'), key: 'Enter', code: 'Enter' })
        g.sendEv({ evType: 'click', target: g.idOf('def'), button: 0, detail: 0 })
        g.sendEv({ evType: 'keyup', target: g.idOf('in-a'), key: 'Enter', code: 'Enter' })
        expect(clicks).toBe(0)
        expect(withSubmits).toHaveLength(0)
        inA.removeEventListener('keydown', cancel)

        // IME composing, textarea, and disabled default button do not submit.
        g.sendEv({ evType: 'keydown', target: g.idOf('in-a'), key: 'Enter', code: 'Enter', isComposing: true })
        g.sendEv({ evType: 'keydown', target: g.idOf('ta'), key: 'Enter', code: 'Enter' })
        def.disabled = true
        g.sendEv({ evType: 'keydown', target: g.idOf('in-a'), key: 'Enter', code: 'Enter' })
        g.sendEv({ evType: 'keyup', target: g.idOf('in-a'), key: 'Enter', code: 'Enter' })
        expect(withSubmits).toHaveLength(0)
        def.disabled = false

        // No default button: single input submits (submitter=null); multiple inputs do not.
        g.sendEv({ evType: 'keydown', target: g.idOf('in-one'), key: 'Enter', code: 'Enter' })
        g.sendEv({ evType: 'keyup', target: g.idOf('in-one'), key: 'Enter', code: 'Enter' })
        g.sendEv({ evType: 'keydown', target: g.idOf('in-t1'), key: 'Enter', code: 'Enter' })
        g.sendEv({ evType: 'keyup', target: g.idOf('in-t1'), key: 'Enter', code: 'Enter' })
        expect(oneSubmits).toEqual([null])
        expect(twoSubmits).toHaveLength(0)

        // <input type="image"> precedes <button type="submit"> in tree order (omitted from form.elements):
        // Enter + Chromium's follow-up click(image, detail=0) submits once with submitter=image.
        const imgSub = g.doc.getElementById('img-sub') as HTMLInputElement
        const imgSubmits: (HTMLElement | null)[] = []
        g.doc.getElementById('img-form')!.addEventListener('submit', (e) => {
            e.preventDefault()
            imgSubmits.push((e as SubmitEvent).submitter ?? null)
        })
        g.sendEv({ evType: 'keydown', target: g.idOf('in-img'), key: 'Enter', code: 'Enter' })
        g.sendEv({ evType: 'click', target: g.idOf('img-sub'), button: 0, detail: 0 })
        g.sendEv({ evType: 'keyup', target: g.idOf('in-img'), key: 'Enter', code: 'Enter' })
        expect(imgSubmits).toEqual([imgSub])
    })
})

describe('frameMirror long calculations', () => {
    test('messages arrive while a plugin calculates and yields', async () => {
        const iframe = document.createElement('iframe')
        document.body.appendChild(iframe)
        const win = iframe.contentWindow as unknown as GuestWin
        const postSpy = vi.spyOn(win.parent, 'postMessage').mockImplementation(() => {})
        const native = vi.fn(() => Promise.resolve())
        const scheduler = { yield: native }
        const intervals: ReturnType<typeof setInterval>[] = []
        // A message is a task of its own in browsers; Node hands over several at once.
        class Channel {
            port1: { onmessage: null | (() => void) } = { onmessage: null }
            port2 = { postMessage: () => { setTimeout(() => this.port1.onmessage?.(), 0) } }
        }
        runInNewContext(frameMirrorScript(null), {
            window: win, document: iframe.contentDocument!, navigator: win.navigator, scheduler, MessageChannel: Channel,
            URL: { createObjectURL: () => 'blob:test', revokeObjectURL: () => {} },
            MutationObserver: win.MutationObserver, Document: win.Document, ShadowRoot: win.ShadowRoot,
            Node: win.Node, Element: win.Element, HTMLElement: win.HTMLElement,
            HTMLAnchorElement: win.HTMLAnchorElement, HTMLButtonElement: win.HTMLButtonElement,
            HTMLInputElement: win.HTMLInputElement, HTMLTextAreaElement: win.HTMLTextAreaElement,
            HTMLFormElement: win.HTMLFormElement, Event: win.Event, MouseEvent: win.MouseEvent,
            PointerEvent: win.PointerEvent, KeyboardEvent: win.KeyboardEvent, SubmitEvent: win.SubmitEvent,
            Blob: win.Blob, File: win.File, FileReader: win.FileReader, DataTransfer: win.DataTransfer,
            setTimeout, clearTimeout, clearInterval,
            setInterval: (fn: () => void, ms?: number) => {
                const id = setInterval(fn, ms)
                intervals.push(id)
                return id
            },
        })
        cleanups.push(() => {
            for (const id of intervals) clearInterval(id)
            postSpy.mockRestore()
            iframe.remove()
        })

        let messages = 0
        const other = new Channel()
        other.port1.onmessage = () => { messages++ }
        other.port2.postMessage()
        const order: number[] = []
        for (let i = 0; i < 5; i++) {
            const pair = [scheduler.yield().then(() => order.push(1)), scheduler.yield().then(() => order.push(2))]
            await Promise.all(pair)
        }

        expect(native).not.toHaveBeenCalled()
        expect(messages).toBe(1)
        expect(order.slice(0, 4)).toEqual([1, 2, 1, 2])
    })
})

describe('frameMirror very long text', () => {
    function mountLong() {
        const iframe = document.createElement('iframe')
        document.body.appendChild(iframe)
        const win = iframe.contentWindow as unknown as GuestWin
        const doc = iframe.contentDocument!
        const posted: string[] = []
        const postSpy = vi.spyOn(win.parent, 'postMessage').mockImplementation((msg: unknown) => {
            posted.push((msg as { json?: string }).json ?? '')
        })
        const rules: { text: string; style: { height: string } }[] = []
        class Sheet {
            cssRules = rules
            insertRule(text: string, index = 0) {
                rules.splice(index, 0, { text, style: { height: '' } })
                return index
            }
            deleteRule(index: number) { rules.splice(index, 1) }
        }
        let sizes: (entries: unknown[]) => void = () => {}
        const intervals: ReturnType<typeof setInterval>[] = []
        runInNewContext(frameMirrorScript(null), {
            window: win, document: doc, navigator: win.navigator,
            URL: { createObjectURL: () => 'blob:test', revokeObjectURL: () => {} },
            MutationObserver: win.MutationObserver, Document: win.Document, ShadowRoot: win.ShadowRoot,
            Node: win.Node, Element: win.Element, HTMLElement: win.HTMLElement,
            HTMLAnchorElement: win.HTMLAnchorElement, HTMLButtonElement: win.HTMLButtonElement,
            HTMLInputElement: win.HTMLInputElement, HTMLTextAreaElement: win.HTMLTextAreaElement,
            HTMLFormElement: win.HTMLFormElement, Event: win.Event, Blob: win.Blob,
            CSSStyleSheet: Sheet,
            ResizeObserver: class {
                constructor(cb: (entries: unknown[]) => void) { sizes = cb }
                observe() {}
                unobserve() {}
            },
            setTimeout, clearTimeout,
            setInterval: (fn: () => void, ms: number) => {
                const id = setInterval(fn, ms)
                intervals.push(id)
                return id
            },
        })
        cleanups.push(() => {
            intervals.forEach(clearInterval)
            postSpy.mockRestore()
            iframe.remove()
        })
        const open = new win.MessageEvent('message', { data: { type: 'PUI_FRAME_IN', kind: 'open' } })
        Object.defineProperty(open, 'source', { value: win.parent })
        win.dispatchEvent(open)
        return { doc, posted, rules, size: (target: Element, width: number) => sizes([{ target, contentRect: { width } }]) }
    }
    const settle = () => new Promise((resolve) => setTimeout(resolve, 120))
    const LONG = '가a '.repeat(10_000)

    test('is not laid out in the core, at once and without telling the client', async () => {
        const { doc, posted, rules, size } = mountLong()
        const box = doc.createElement('div')
        doc.body.appendChild(box)
        box.innerHTML = LONG
        // Before the observers run: plugins measure right after writing.
        expect(box.hasAttribute('data-pui-long')).toBe(true)
        size(box, 300)
        expect(rules.at(-1)!.style.height).toBe('26000px')
        await settle()
        expect(box.textContent).toBe(LONG)
        const sent = posted.join('')
        expect(sent).toContain(LONG)
        expect(sent).not.toContain('data-pui-long')
    })

    test('covers text nodes put in by hand and lets go when the text is short again', async () => {
        const { doc, rules } = mountLong()
        const pre = doc.createElement('pre')
        pre.appendChild(doc.createTextNode(LONG))
        const field = doc.createElement('textarea')
        field.appendChild(doc.createTextNode(LONG))
        const short = doc.createElement('p')
        short.textContent = 'short'
        doc.body.append(pre, field, short)
        await settle()
        expect(pre.hasAttribute('data-pui-long')).toBe(true)
        expect(field.hasAttribute('data-pui-long')).toBe(false)
        expect(short.hasAttribute('data-pui-long')).toBe(false)
        expect(rules).toHaveLength(2)
        pre.firstChild!.nodeValue = 'short'
        await settle()
        expect(pre.hasAttribute('data-pui-long')).toBe(false)
        expect(rules).toHaveLength(1)
    })
})
