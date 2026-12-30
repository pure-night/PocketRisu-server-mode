// Plugin UI relay (experiment): windows of V3 plugins in the core.
//
// A plugin draws its own window (showContainer) inside its sandboxed frame,
// which the core page cannot look into. This script is put into the frame
// ahead of the plugin's code and mirrors the frame's document to the core
// page, which passes it on to the phone. The phone's touches, typing and
// scrolling come back the same way and are replayed on the frame's elements.
//
// blob: addresses made in the frame open nowhere else, so their data is kept
// and sent instead; downloads and file pickers are handed to the phone. The
// frame also answers questions about the device (screen size, touch, model)
// as the phone would, since the plugin's code decides by them.

import { DomMirror } from './domSync'

export type PhoneDevice = {
    ua: string
    platform: string
    maxTouchPoints: number
    dpr: number
    width: number
    height: number
    // Results of the pointer/hover media features on the phone, e.g. "pointer:coarse".
    media: Record<string, boolean>
}

// Runs inside the frame: no names from this module, its source is copied.
function frameGuest(Mirror: any, initialDevice: any) {
    // Larger data is not put into a message as a whole.
    const MAX_INLINE_BYTES = 24 * 1024 * 1024
    const post = (msg: any) => window.parent.postMessage({ type: 'PUI_FRAME', ...msg }, '*')

    // ---- the phone's device ----
    let device = initialDevice
    const nav = navigator as any
    const defineGetter = (obj: any, prop: string, get: () => unknown) => {
        try {
            Object.defineProperty(obj, prop, { configurable: true, get })
        } catch {}
    }
    const real = {
        ua: nav.userAgent,
        platform: nav.platform,
        maxTouchPoints: nav.maxTouchPoints,
        dpr: window.devicePixelRatio,
        uaData: nav.userAgentData,
    }
    defineGetter(nav, 'userAgent', () => device?.ua ?? real.ua)
    defineGetter(nav, 'appVersion', () => (device?.ua ?? real.ua).replace(/^Mozilla\//, ''))
    defineGetter(nav, 'platform', () => device?.platform ?? real.platform)
    defineGetter(nav, 'maxTouchPoints', () => device?.maxTouchPoints ?? real.maxTouchPoints)
    // Safari has none; a phone Chrome's would say mobile, which this one does not.
    defineGetter(nav, 'userAgentData', () => (device ? undefined : real.uaData))
    defineGetter(window, 'devicePixelRatio', () => device?.dpr ?? real.dpr)
    const origMatchMedia = window.matchMedia.bind(window)
    const MEDIA_RE = /\(\s*(any-pointer|pointer|any-hover|hover)\s*(?::\s*(coarse|fine|none|hover)\s*)?\)/gi
    window.matchMedia = function (query: string) {
        let q = String(query)
        if (device?.media) {
            q = q.replace(MEDIA_RE, (whole: string, feature: string, value?: string) => {
                const f = feature.toLowerCase()
                let result: boolean | undefined
                if (value) result = device.media[`${f}:${value.toLowerCase()}`]
                else result = device.media[`${f}:none`] === undefined ? undefined : !device.media[`${f}:none`]
                if (result === undefined) return whole
                return result ? '(min-width: 0px)' : '(min-width: 99999999px)'
            })
        }
        return origMatchMedia(q)
    }

    // ---- blob data ----
    const blobs = new Map<string, Blob>()
    const blobTexts = new Map<string, Promise<string | null>>()
    const readDataUrl = (blob: Blob) => new Promise<string | null>((resolve) => {
        const reader = new FileReader()
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null)
        reader.onerror = () => resolve(null)
        reader.readAsDataURL(blob)
    })
    const blobDataUrl = (url: string): Promise<string | null> => {
        const blob = blobs.get(url)
        if (!blob || blob.size > MAX_INLINE_BYTES) return Promise.resolve(null)
        let text = blobTexts.get(url)
        if (!text) blobTexts.set(url, (text = readDataUrl(blob)))
        return text
    }
    const origCreate = URL.createObjectURL.bind(URL)
    const origRevoke = URL.revokeObjectURL.bind(URL)
    URL.createObjectURL = function (obj: any) {
        const url = origCreate(obj)
        if (obj instanceof Blob) blobs.set(url, obj)
        return url
    }
    URL.revokeObjectURL = function (url: string) {
        origRevoke(url)
        // Still needed for what was already drawn with it.
        setTimeout(() => {
            blobs.delete(url)
            blobTexts.delete(url)
        }, 60_000)
    }
    const inlineBlobs = async (text: string) => {
        const found = text.match(/blob:[^"'\s)\\]+/g)
        if (!found) return text
        for (const url of new Set(found)) {
            const data = await blobDataUrl(url)
            if (data) text = text.split(url).join(data)
        }
        return text
    }

    let live = false

    // One queue, so messages keep their order while blob data is read.
    // always: also wanted while the window is not open (downloads, pickers).
    let queue: Promise<void> = Promise.resolve()
    const postJson = (msg: any, always = false) => {
        queue = queue.then(async () => {
            const json = JSON.stringify(msg)
            post({ json: json.includes('blob:') ? await inlineBlobs(json) : json, always })
        }).catch(() => {})
    }

    // The open attribute alone does not put a dialog above the rest of
    // the document. Include modal state when a dialog can enter or leave.
    const sendBatch = (batch: any) => {
        let modals: string[] | undefined
        if (batch.snap || batch.ch || batch.at?.some((entry: any) => 'open' in entry.a)) {
            try {
                modals = []
                for (const el of document.querySelectorAll('dialog:modal')) {
                    const id = mirror.getId(el)
                    if (id) modals.push(id)
                }
            } catch { modals = undefined } // older engines without :modal
        }
        wantInline(batch)
        postJson({ kind: 'batch', batch, modals })
    }

    // ---- events the phone sends only when the plugin listens for them ----
    // The mouse passing over the window would be a constant stream otherwise.
    const WANTS: Record<string, string> = {
        pointermove: 'move', mousemove: 'move', pointerrawupdate: 'move',
        pointerover: 'over', pointerout: 'over', pointerenter: 'over', pointerleave: 'over',
        mouseover: 'over', mouseout: 'over', mouseenter: 'over', mouseleave: 'over',
        wheel: 'wheel', mousewheel: 'wheel', paste: 'paste',
    }
    const wanted = new Set<string>()
    const sendWants = () => postJson({ kind: 'wants', types: [...wanted] })
    const want = (type: string) => {
        const group = Object.prototype.hasOwnProperty.call(WANTS, type) ? WANTS[type] : undefined
        if (!group || wanted.has(group)) return
        wanted.add(group)
        if (live) sendWants()
    }
    const INLINE_RE = /"on(pointer\w+|mouse\w+|wheel|paste)"/g
    const wantInline = (batch: any) => {
        if (wanted.size === 4) return
        for (const m of JSON.stringify(batch).matchAll(INLINE_RE)) want(m[1])
    }
    const targetProto: any = typeof EventTarget !== 'undefined' ? EventTarget.prototype : {}
    const origAddListener = targetProto.addEventListener
    targetProto.addEventListener = function (this: EventTarget, type: string, ...rest: any[]) {
        want(String(type))
        return (origAddListener as any).call(this ?? window, type, ...rest)
    }
    for (const owner of [
        typeof HTMLElement !== 'undefined' ? HTMLElement.prototype : null,
        typeof SVGElement !== 'undefined' ? SVGElement.prototype : null,
        typeof Document !== 'undefined' ? Document.prototype : null,
        window,
    ] as any[]) {
        if (!owner) continue
        for (const type of Object.keys(WANTS)) {
            const desc = Object.getOwnPropertyDescriptor(owner, `on${type}`)
            if (!desc?.set || !desc.configurable) continue
            Object.defineProperty(owner, `on${type}`, {
                ...desc,
                set(this: any, handler: unknown) {
                    if (handler) want(type)
                    desc.set!.call(this, handler)
                },
            })
        }
    }

    // ---- shadow roots ----
    // Also closed ones: the phone needs what is drawn inside them.
    const shadowRoots = new WeakMap<Element, ShadowRoot>()
    const shadowListeners: ((root: ShadowRoot) => void)[] = []
    const origAttachShadow = typeof Element !== 'undefined' ? Element.prototype.attachShadow : undefined
    if (typeof origAttachShadow === 'function') {
        Element.prototype.attachShadow = function (this: Element, init: ShadowRootInit) {
            const root = origAttachShadow.call(this, init)
            shadowRoots.set(this, root)
            try { mirror.shadowAttached(this) } catch {} // before the mirror exists
            return root
        }
    }

    // ---- long calculations ----
    // Chromium resumes scheduler.yield() before any waiting timer or message, so
    // a plugin that calculates for long and yields in between still stops every
    // other plugin and its own buttons (they arrive as messages). Take a turn
    // behind what is already waiting instead.
    const sched = (globalThis as any).scheduler
    if (typeof sched?.yield === 'function' && typeof MessageChannel === 'function') {
        const turns: (() => void)[] = []
        const turn = new MessageChannel()
        turn.port1.onmessage = () => turns.shift()?.()
        const takeTurn = () => new Promise<void>((resolve) => {
            turns.push(resolve)
            turn.port2.postMessage(0)
        })
        try { Object.defineProperty(sched, 'yield', { value: takeTurn, configurable: true, writable: true }) } catch {}
    }

    // ---- very long text ----
    // Chromium's line breaking gets far slower and takes gigabytes on one very
    // long line of mixed scripts (Korean in code), and plugins share a process:
    // 200,000 characters stopped all of them for minutes. The phone draws the
    // text itself, so here such an element is not wrapped; it only keeps about
    // the height it would have, for scrolling.
    const LONG_TEXT = 20_000
    const LONG_ATTR = 'data-pui-long'
    const longRules = new Map<Element, { rule: CSSStyleRule; length: number }>()
    let longSheet: CSSStyleSheet | null = null
    let longSeq = 0
    try {
        longSheet = new CSSStyleSheet()
        longSheet.insertRule(`[${LONG_ATTR}]{font-size:0!important;white-space:pre!important}`)
        document.adoptedStyleSheets = [...document.adoptedStyleSheets, longSheet]
    } catch { longSheet = null }
    const sizeLong = (el: Element, width: number) => {
        const long = longRules.get(el)
        // Rather too tall than too short: a shorter one would pull the phone's scroll back.
        if (long && width > 0) long.rule.style.height = `${Math.ceil(long.length * 260 / width)}px`
    }
    const longSizes = longSheet && typeof ResizeObserver !== 'undefined'
        ? new ResizeObserver((entries) => {
            for (const entry of entries) {
                if (entry.target.isConnected) sizeLong(entry.target, entry.contentRect.width)
                else unmarkLong(entry.target)
            }
        })
        : null
    const unmarkLong = (el: Element) => {
        const long = longRules.get(el)
        if (!long) return
        longRules.delete(el)
        longSizes?.unobserve(el)
        el.removeAttribute(LONG_ATTR)
        const index = Array.prototype.indexOf.call(longSheet!.cssRules, long.rule)
        if (index >= 0) longSheet!.deleteRule(index)
    }
    const checkLong = (el: Element) => {
        if (!longSizes || !(el instanceof HTMLElement)) return
        // A text field has no ::after to keep its height, and plugins size it by its text.
        if (el.localName === 'style' || el.localName === 'script' || el.localName === 'textarea') return
        let length = 0
        for (let n = el.firstChild; n; n = n.nextSibling) {
            if (n.nodeType === 3) length += (n as Text).length
        }
        if (length <= LONG_TEXT) return unmarkLong(el)
        const long = longRules.get(el)
        if (long) {
            long.length = length
            return
        }
        const key = String(++longSeq)
        const index = longSheet!.insertRule(`[${LONG_ATTR}="${key}"]::after{content:"";display:block}`, longSheet!.cssRules.length)
        longRules.set(el, { rule: longSheet!.cssRules[index] as CSSStyleRule, length })
        el.setAttribute(LONG_ATTR, key)
        longSizes.observe(el)
    }
    const checkLongIn = (root: Node) => {
        if (root.nodeType === 3) {
            if ((root as Text).length > LONG_TEXT && root.parentElement) checkLong(root.parentElement)
            return
        }
        const texts = document.createTreeWalker(root, 4)
        for (let n = texts.nextNode(); n; n = texts.nextNode()) {
            if ((n as Text).length > LONG_TEXT && n.parentElement) checkLong(n.parentElement)
        }
    }
    if (longSizes) {
        const watchLong = new MutationObserver((records) => {
            for (const rec of records) {
                rec.addedNodes.forEach(checkLongIn)
                if (rec.type === 'characterData') checkLongIn(rec.target)
                const el = rec.type === 'characterData' ? rec.target.parentElement : rec.target
                if (el && longRules.has(el as Element)) checkLong(el as Element)
            }
        })
        const watched = { childList: true, characterData: true, subtree: true }
        watchLong.observe(document.documentElement, watched)
        shadowListeners.push((root) => {
            try { root.adoptedStyleSheets = [...root.adoptedStyleSheets, longSheet!] } catch {}
            watchLong.observe(root, watched)
            checkLongIn(root)
        })
        // The observer runs after the plugin's own code, which may already
        // measure or scroll to what it just wrote.
        for (const [proto, prop] of [[Node.prototype, 'textContent'], [Element.prototype, 'innerHTML']] as const) {
            const desc = Object.getOwnPropertyDescriptor(proto, prop)
            if (!desc?.set || !desc.configurable) continue
            Object.defineProperty(proto, prop, {
                ...desc,
                set(this: Node, value: unknown) {
                    desc.set!.call(this, value)
                    if (typeof value === 'string' && value.length > LONG_TEXT) checkLongIn(this)
                },
            })
        }
    }

    const mirror = new Mirror({
        doc: document,
        prefix: 'f',
        send: (batch: any) => {
            if (live) sendBatch(batch)
        },
        skipElement: (el: Element) => el.localName === 'script',
        // Marks this script puts on long text are for this document only.
        skipAttr: (name: string) => name === LONG_ATTR,
        styleText: true,
        sanitize: false,
        flushDelayMs: 50,
        shadowOf: (el: Element) => shadowRoots.get(el) ?? el.shadowRoot ?? null,
        onShadowRoot: (root: ShadowRoot) => {
            for (const listen of shadowListeners) listen(root)
        },
    })
    mirror.start()

    // Form values set by script are properties, not attributes; send them too.
    let sentProps = new Map<string, string>()
    const propOf = (el: any) => (el.type === 'checkbox' || el.type === 'radio') ? (el.checked ? '1' : '0') : String(el.value ?? '')
    const checkProps = () => {
        if (!live) return
        const out: Record<string, string> = {}
        let any = false
        document.querySelectorAll('input,textarea,select').forEach((el: any) => {
            if (el.type === 'file') return
            const id = mirror.getId(el)
            if (!id) return
            const v = propOf(el)
            if (sentProps.get(id) === v) return
            sentProps.set(id, v)
            out[id] = v
            any = true
        })
        const sel = readSelection()
        const selText = JSON.stringify(sel)
        const moved = sel !== null && selText !== lastSelection
        lastSelection = selText
        // n: the phone's last edit these already include.
        if (any || moved) postJson({ kind: 'props', props: out, n: lastEdit, ...(moved ? { sel } : {}) })
    }
    setInterval(checkProps, 300)
    let propsSoon: ReturnType<typeof setTimeout> | null = null
    const checkPropsSoon = () => {
        propsSoon ??= setTimeout(() => {
            propsSoon = null
            mirror.flush()
            checkProps()
        }, 40)
    }

    // ---- focus and the caret, both ways ----
    let lastEdit = 0
    let lastSelection = 'null'
    const activeField = (): any => {
        let el: any = document.activeElement
        while (el) {
            const inner = (shadowRoots.get(el) ?? el.shadowRoot)?.activeElement
            if (!inner) break
            el = inner
        }
        return el && el !== document.body && el !== document.documentElement ? el : null
    }
    const isTextField = (el: any) => el?.localName === 'textarea' || (el?.localName === 'input' && el.type !== 'file')
    // Positions name a node both sides know: [text id, offset], or
    // [element id, id of the child after it].
    const readSelection = (): any => {
        const el = activeField()
        if (!el) return null
        const id = mirror.getId(el)
        if (!id) return null
        if (isTextField(el)) {
            try {
                return typeof el.selectionStart === 'number' ? { t: id, s: el.selectionStart, e: el.selectionEnd, d: el.selectionDirection ?? 'none' } : null
            } catch { return null }
        }
        if (!el.isContentEditable) return null
        const sel = document.getSelection()
        if (!sel?.anchorNode || !sel.focusNode || !el.contains(sel.anchorNode) || !el.contains(sel.focusNode)) return null
        const a = mirror.pointOf(sel.anchorNode, sel.anchorOffset)
        const f = mirror.pointOf(sel.focusNode, sel.focusOffset)
        return a && f ? { t: id, a, f } : null
    }
    // A browser fires `select` for marked text, not for a caret that moved. Setting
    // the caret from here would fire it, so that one is kept from the plugin.
    const movedCarets = new WeakMap<object, number>()
    window.addEventListener('select', (e) => {
        const el: any = e.target
        const left = el ? movedCarets.get(el) ?? 0 : 0
        if (!left || !e.isTrusted) return
        movedCarets.set(el, left - 1)
        e.stopImmediatePropagation()
    }, true)
    const applySelection = (sel: any) => {
        const el: any = sel && mirror.nodeOf.get(sel.t)
        if (!el) return
        try {
            if (typeof sel.s === 'number') {
                if (el.selectionStart !== sel.s || el.selectionEnd !== sel.e) {
                    if (sel.s === sel.e) movedCarets.set(el, (movedCarets.get(el) ?? 0) + 1)
                    el.setSelectionRange(sel.s, sel.e, sel.d)
                }
            } else {
                const a = mirror.pointAt(sel.a)
                const f = mirror.pointAt(sel.f)
                if (a && f) document.getSelection()?.setBaseAndExtent(a.node, a.offset, f.node, f.offset)
            }
        } catch {}
        lastSelection = JSON.stringify(readSelection())
    }
    let focusFromPhone = false
    const origFocus = HTMLElement.prototype.focus
    const origBlur = HTMLElement.prototype.blur
    HTMLElement.prototype.focus = function (this: HTMLElement, options?: FocusOptions) {
        if (focusFromPhone || !live) return origFocus.call(this, options)
        moveFocus(this, true, options)
        if (activeField() === this) tellFocus(!!options?.preventScroll)
    }
    HTMLElement.prototype.blur = function (this: HTMLElement) {
        if (focusFromPhone || !live) return origBlur.call(this)
        moveFocus(this, false)
        const id = mirror.getId(this)
        if (id) postJson({ kind: 'blur', id })
    }
    // Sent once the plugin is done, with the caret it may have set after focus().
    let focusTold = false
    const tellFocus = (preventScroll: boolean) => {
        if (focusTold) return
        focusTold = true
        queueMicrotask(() => {
            focusTold = false
            const el = activeField()
            mirror.flush()
            const id = el && mirror.getId(el)
            if (!id) return
            const sel = readSelection()
            lastSelection = JSON.stringify(sel)
            postJson({ kind: 'focus', id, preventScroll, ...(sel ? { sel } : {}) })
        })
    }
    // A plugin that cancels mousedown (a toolbar button) keeps the focus where
    // it was. The phone has moved it by then, so it is told to put it back.
    let keepFocus = false
    const keptPresses = new WeakSet<object>()
    const afterMousedown = (target: any, id: unknown, prevented: boolean) => {
        keepFocus = prevented
        if (prevented !== keptPresses.has(target) && typeof id === 'string') {
            if (prevented) keptPresses.add(target)
            else keptPresses.delete(target)
            const el = activeField()
            const field = el && mirror.getId(el)
            const sel = readSelection()
            postJson({ kind: 'keeps-focus', id, keeps: prevented, ...(prevented && field ? { field, ...(sel ? { sel } : {}) } : {}) })
        }
    }
    // The page here may not have the browser's focus: then no focus events
    // come by themselves, and they are made.
    const moveFocus = (el: any, gained: boolean, options: FocusOptions = { preventScroll: true }) => {
        const before = activeField()
        if (gained ? before === el : before !== el) return
        let seen = false
        const see = () => { seen = true }
        const type = gained ? 'focus' : 'blur'
        el.addEventListener(type, see, true)
        focusFromPhone = true
        try {
            if (gained) origFocus.call(el, options)
            else origBlur.call(el)
        } catch {} finally {
            focusFromPhone = false
            el.removeEventListener(type, see, true)
        }
        if (seen || (gained ? activeField() !== el : activeField() === el)) return
        const fire = (to: any, name: string, related: any) => to?.dispatchEvent(new FocusEvent(name, {
            bubbles: name === 'focusin' || name === 'focusout', composed: true, relatedTarget: related,
        }))
        if (gained) {
            if (before) { fire(before, 'blur', el); fire(before, 'focusout', el) }
            fire(el, 'focus', before)
            fire(el, 'focusin', before)
        } else {
            fire(el, 'blur', null)
            fire(el, 'focusout', null)
        }
    }

    // ---- copying: the phone's clipboard ----
    const origExec = typeof document.execCommand === 'function' ? document.execCommand.bind(document) : null
    if (origExec) {
        document.execCommand = function (command: string, ...rest: any[]) {
            const name = String(command).toLowerCase()
            if (name !== 'copy' && name !== 'cut') return (origExec as any)(command, ...rest)
            const field = activeField()
            const fieldText = isTextField(field) && typeof field.selectionStart === 'number'
                ? String(field.value).slice(field.selectionStart, field.selectionEnd) : ''
            const sel = document.getSelection()
            const data = new DataTransfer()
            const taken = !(field ?? sel?.anchorNode?.parentElement ?? document.body)
                .dispatchEvent(new ClipboardEvent(name, { bubbles: true, cancelable: true, composed: true, clipboardData: data }))
            let text = fieldText || String(sel ?? '')
            let html = ''
            if (taken) {
                text = data.getData('text/plain')
                html = data.getData('text/html')
            } else {
                if (!fieldText && sel?.rangeCount && !sel.isCollapsed) {
                    const box = document.createElement('div')
                    box.append(sel.getRangeAt(0).cloneContents())
                    html = box.innerHTML
                }
                if (text && name === 'cut') origExec('delete')
            }
            if (!text && !html) return false
            postJson({ kind: 'copy', text, html }, true)
            return true
        }
    }

    // ---- sounds: played on the phone, this browser is silent ----
    const MEDIA_SOURCES_KEPT = 64
    const mediaIds = new WeakMap<HTMLMediaElement, number>()
    const mediaRouted = new WeakSet<HTMLMediaElement>()
    const mediaSources = new Map<string, number>()
    let mediaSeq = 0
    let mediaSourceSeq = 0
    const sendMedia = (el: HTMLMediaElement, playing: boolean) => {
        if (mediaRouted.has(el)) return
        const src = el.currentSrc && (!el.src || el.currentSrc === el.src) ? el.currentSrc : el.src || el.currentSrc || el.querySelector('source')?.src || ''
        if (!src) return
        let id = mediaIds.get(el)
        if (!id) {
            mediaIds.set(el, (id = ++mediaSeq))
            for (const type of ['volumechange', 'seeked', 'ratechange']) {
                el.addEventListener(type, () => { if (!el.paused) sendMedia(el, true) })
            }
        }
        const msg: any = {
            kind: 'media', id, playing, time: el.currentTime, volume: el.volume, muted: el.muted,
            loop: el.loop, rate: el.playbackRate, node: el.isConnected && live ? mirror.getId(el) : undefined,
        }
        let source = mediaSources.get(src)
        if (!source) {
            mediaSources.set(src, (source = ++mediaSourceSeq))
            msg.src = src
            if (mediaSources.size > MEDIA_SOURCES_KEPT) mediaSources.delete(mediaSources.keys().next().value!)
        }
        msg.source = source
        postJson(msg, true)
    }
    if (typeof HTMLMediaElement !== 'undefined') {
        const origPlay = HTMLMediaElement.prototype.play
        const origPause = HTMLMediaElement.prototype.pause
        HTMLMediaElement.prototype.play = function (this: HTMLMediaElement) {
            const result = origPlay.call(this)
            sendMedia(this, true)
            return result
        }
        HTMLMediaElement.prototype.pause = function (this: HTMLMediaElement) {
            const playing = !this.paused
            origPause.call(this)
            if (playing) sendMedia(this, false)
        }
    }
    // Web Audio: what would go to the speakers is sent as samples while it is not silent.
    if (typeof AudioContext !== 'undefined' && typeof AudioNode !== 'undefined') {
        const taps = new WeakMap<BaseAudioContext, AudioNode>()
        const origConnect = AudioNode.prototype.connect as any
        const origDisconnect = AudioNode.prototype.disconnect as any
        let tapSeq = 0
        const tapOf = (ctx: BaseAudioContext): AudioNode => {
            const known = taps.get(ctx)
            if (known) return known
            const input = ctx.createGain()
            const tap = ctx.createScriptProcessor(2048, 2, 2)
            const id = ++tapSeq
            let quiet = 3
            tap.onaudioprocess = (e) => {
                const left = e.inputBuffer.getChannelData(0)
                const right = e.inputBuffer.getChannelData(1)
                let peak = 0
                for (let i = 0; i < left.length; i++) peak = Math.max(peak, Math.abs(left[i]), Math.abs(right[i]))
                quiet = peak > 0.0001 ? 0 : quiet + 1
                if (quiet > 2) return
                const pcm = new Int16Array(left.length * 2)
                for (let i = 0; i < left.length; i++) {
                    pcm[2 * i] = Math.max(-1, Math.min(1, left[i])) * 32767
                    pcm[2 * i + 1] = Math.max(-1, Math.min(1, right[i])) * 32767
                }
                const bytes = new Uint8Array(pcm.buffer)
                let bin = ''
                for (let i = 0; i < bytes.length; i += 0x4000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x4000))
                post({ json: JSON.stringify({ kind: 'pcm', id, rate: ctx.sampleRate, data: btoa(bin) }), always: true })
            }
            origConnect.call(input, tap)
            origConnect.call(tap, ctx.destination)
            taps.set(ctx, input)
            return input
        }
        const speakers = (node: unknown) => node instanceof AudioDestinationNode && !(node.context instanceof OfflineAudioContext)
        AudioNode.prototype.connect = function (this: AudioNode, to: any, ...rest: any[]) {
            if (!speakers(to)) return origConnect.call(this, to, ...rest)
            origConnect.call(this, tapOf(to.context), ...rest)
            return to
        } as any
        AudioNode.prototype.disconnect = function (this: AudioNode, to?: any, ...rest: any[]) {
            if (to === undefined) return origDisconnect.call(this)
            return origDisconnect.call(this, speakers(to) ? tapOf(to.context) : to, ...rest)
        } as any
        const origMediaSource = AudioContext.prototype.createMediaElementSource
        AudioContext.prototype.createMediaElementSource = function (this: AudioContext, el: HTMLMediaElement) {
            const node = origMediaSource.call(this, el)
            if (!el.paused) sendMedia(el, false)
            mediaRouted.add(el)
            return node
        }
    }

    // ---- scrolling, both ways ----
    const scrollIdOf = (el: any) => (el === document || el === document.scrollingElement || el === document.documentElement || el === document.body) ? 'doc' : mirror.getId(el)
    const scrollElOf = (id: string) => id === 'doc' ? document.scrollingElement : mirror.nodeOf.get(id)
    // Positions the phone set here: their scroll events are not sent back.
    const fromPhone = new Map<any, { top: number; left: number }>()
    const scrollTimers = new Map<any, ReturnType<typeof setTimeout>>()
    const onScroll = (e: Event) => {
        if (!live) return
        const el: any = e.target === document ? document.scrollingElement : e.target
        if (!el) return
        const expected = fromPhone.get(el)
        if (expected && Math.abs(expected.top - el.scrollTop) < 2 && Math.abs(expected.left - el.scrollLeft) < 2) return
        fromPhone.delete(el)
        if (scrollTimers.has(el)) return
        scrollTimers.set(el, setTimeout(() => {
            scrollTimers.delete(el)
            // What was drawn so far goes first: the position may not exist without it.
            mirror.flush()
            const id = scrollIdOf(el)
            if (id) postJson({ kind: 'scroll', id, top: el.scrollTop, left: el.scrollLeft })
        }, 50))
    }
    window.addEventListener('scroll', onScroll, { capture: true, passive: true })
    // Scrolling inside a shadow tree does not reach the window.
    shadowListeners.push((root) => root.addEventListener('scroll', onScroll, { capture: true, passive: true }))

    // ---- canvas pixels ----
    // Drawing on a canvas changes no DOM, so changed canvases are sent as
    // pictures a few times a second (like session-replay tools do). WebGL
    // canvases keep their drawing buffer so the picture can be read later.
    const CANVAS_INTERVAL_MS = 125
    type CanvasState = { dirty: boolean; busy: boolean; epoch: number; failed: boolean }
    const canvasState = new WeakMap<HTMLCanvasElement, CanvasState>()
    const canvasRefs = new Set<WeakRef<HTMLCanvasElement>>()
    let canvasEpoch = 0
    const canCapture = typeof HTMLCanvasElement !== 'undefined' && typeof CanvasRenderingContext2D !== 'undefined' && typeof WeakRef !== 'undefined'
    if (canCapture) {
        const origGetContext = HTMLCanvasElement.prototype.getContext
        const GL_KINDS = ['webgl', 'webgl2', 'experimental-webgl']
        HTMLCanvasElement.prototype.getContext = function (this: HTMLCanvasElement, kind: string, ...rest: any[]) {
            if (GL_KINDS.includes(kind)) {
                const opts = rest[0] && typeof rest[0] === 'object' ? rest[0] : {}
                rest = [{ ...opts, preserveDrawingBuffer: true }, ...rest.slice(1)]
            }
            const ctx = (origGetContext as any).call(this, kind, ...rest)
            if (ctx && (kind === '2d' || GL_KINDS.includes(kind)) && !canvasState.has(this)) {
                canvasState.set(this, { dirty: true, busy: false, epoch: -1, failed: false })
                canvasRefs.add(new WeakRef(this))
            }
            return ctx
        } as any
        const ctxProto = CanvasRenderingContext2D.prototype as any
        for (const name of ['clearRect', 'fillRect', 'strokeRect', 'fill', 'stroke', 'drawImage', 'putImageData', 'fillText', 'strokeText', 'reset', 'drawFocusIfNeeded']) {
            const orig = ctxProto[name]
            if (typeof orig !== 'function') continue
            ctxProto[name] = function (this: CanvasRenderingContext2D, ...args: any[]) {
                const st = canvasState.get(this.canvas)
                if (st) st.dirty = true
                return orig.apply(this, args)
            }
        }
        for (const glProto of [
            typeof WebGLRenderingContext !== 'undefined' ? WebGLRenderingContext.prototype : null,
            typeof WebGL2RenderingContext !== 'undefined' ? WebGL2RenderingContext.prototype : null,
        ] as any[]) {
            if (!glProto) continue
            for (const name of ['clear', 'drawArrays', 'drawElements', 'drawArraysInstanced', 'drawElementsInstanced', 'drawRangeElements', 'blitFramebuffer']) {
                const orig = glProto[name]
                if (typeof orig !== 'function') continue
                glProto[name] = function (this: WebGLRenderingContext, ...args: any[]) {
                    const st = canvasState.get(this.canvas as HTMLCanvasElement)
                    if (st) st.dirty = true
                    return orig.apply(this, args)
                }
            }
        }
    }
    const sendCanvas = (canvas: HTMLCanvasElement, st: CanvasState, id: string) => {
        st.busy = true
        st.dirty = false
        st.epoch = canvasEpoch
        try {
            canvas.toBlob((blob) => {
                if (!blob) { st.busy = false; return }
                const reader = new FileReader()
                reader.onload = () => {
                    st.busy = false
                    if (live && typeof reader.result === 'string') postJson({ kind: 'canvas', id, data: reader.result })
                }
                reader.onerror = () => { st.busy = false }
                reader.readAsDataURL(blob)
            }, 'image/webp', 0.7)
        } catch {
            st.busy = false
            st.failed = true // tainted by another site's image
        }
    }
    if (canCapture) setInterval(() => {
        if (!live) return
        for (const ref of canvasRefs) {
            const canvas = ref.deref()
            if (!canvas) { canvasRefs.delete(ref); continue }
            const st = canvasState.get(canvas)
            if (!st || st.busy || st.failed || !canvas.isConnected || !canvas.width || !canvas.height) continue
            if (!st.dirty && st.epoch === canvasEpoch) continue
            // Only once the phone has the element (the batch goes first in the queue).
            const id = mirror.getId(canvas)
            if (id) sendCanvas(canvas, st, id)
        }
    }, CANVAS_INTERVAL_MS)

    // ---- downloads ----
    // Big files go in pieces, and wait for the phone to keep up.
    const WHOLE_FILE_BYTES = 8 * 1024 * 1024
    const PIECE_BYTES = 3 * 512 * 1024
    const PIECES_AHEAD = 4
    const sending = new Map<number, { taken: number; wake: () => void }>()
    let sendSeq = 0
    const sendFile = async (name: string, blob: Blob) => {
        const reqId = ++sendSeq
        const state = { taken: 0, wake: () => {} }
        sending.set(reqId, state)
        const tell = (msg: any) => post({ json: JSON.stringify({ reqId, ...msg }), always: true })
        try {
            tell({ kind: 'file-start', name, type: blob.type, size: blob.size })
            let sent = 0
            for (let at = 0; at < blob.size; at += PIECE_BYTES) {
                while (sent - state.taken >= PIECES_AHEAD) {
                    const before = state.taken
                    await new Promise<void>((resolve) => {
                        const timer = setTimeout(resolve, 60_000)
                        state.wake = () => { clearTimeout(timer); resolve() }
                    })
                    if (state.taken === before) return // the phone is gone
                }
                const piece = await readDataUrl(blob.slice(at, at + PIECE_BYTES))
                if (piece === null) return
                tell({ kind: 'file-piece', data: piece.slice(piece.indexOf(',') + 1) })
                sent++
            }
            tell({ kind: 'file-end' })
        } finally {
            sending.delete(reqId)
        }
    }
    const dataUrlFile = (url: string): Blob | null => {
        const head = /^data:([^,]*),/i.exec(url.slice(0, 1024))
        if (!head) return null
        const base64 = /;base64$/i.test(head[1])
        const body = decodeURIComponent(url.slice(head[0].length))
        const type = head[1].replace(/;base64$/i, '')
        if (!base64) return new Blob([body], { type })
        const bin = atob(body)
        const bytes = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
        return new Blob([bytes], { type })
    }
    const download = (a: HTMLAnchorElement) => {
        const href = a.getAttribute('href') ?? ''
        const name = a.getAttribute('download') || 'download'
        let blob = blobs.get(href) ?? null
        if (href.startsWith('data:') && href.length > WHOLE_FILE_BYTES) {
            try { blob = dataUrlFile(href) } catch {}
        }
        if (blob && blob.size > WHOLE_FILE_BYTES) {
            void sendFile(name, blob)
            return
        }
        queue = queue.then(async () => {
            const url = href.startsWith('blob:') ? await blobDataUrl(href) : href
            if (url) post({ json: JSON.stringify({ kind: 'download', name, url }), always: true })
        }).catch(() => {})
    }
    const isDownload = (a: HTMLAnchorElement) => a.hasAttribute('download') || /^(blob|data):/.test(a.getAttribute('href') ?? '')
    const origClick = HTMLAnchorElement.prototype.click
    HTMLAnchorElement.prototype.click = function (this: HTMLAnchorElement) {
        if (isDownload(this)) {
            download(this)
            return
        }
        return origClick.call(this)
    }
    window.addEventListener('click', (e) => {
        if (e.defaultPrevented) return
        const a = (e.target as Element | null)?.closest?.('a') as HTMLAnchorElement | null
        if (a && isDownload(a)) {
            e.preventDefault()
            download(a)
        }
    })

    // ---- file pickers open on the phone ----
    const pickers = new Map<number, HTMLInputElement>()
    let pickSeq = 0
    const requestFiles = (input: HTMLInputElement) => {
        const reqId = ++pickSeq
        pickers.set(reqId, input)
        postJson({ kind: 'pick-file', reqId, accept: input.accept ?? '', multiple: !!input.multiple }, true)
    }
    const origInputClick = HTMLInputElement.prototype.click
    HTMLInputElement.prototype.click = function (this: HTMLInputElement) {
        if (this.type === 'file') {
            requestFiles(this)
            return
        }
        return origInputClick.call(this)
    }
    const origShowPicker = (HTMLInputElement.prototype as any).showPicker
    if (typeof origShowPicker === 'function') {
        ;(HTMLInputElement.prototype as any).showPicker = function (this: HTMLInputElement) {
            if (this.type === 'file') {
                requestFiles(this)
                return
            }
            return origShowPicker.call(this)
        }
    }
    const filesOf = (files: any[]) => {
        const dt = new DataTransfer()
        for (const f of files) {
            const data = f.data instanceof ArrayBuffer ? f.data : new ArrayBuffer(0)
            dt.items.add(new File([data], String(f.name ?? 'file'), { type: String(f.type ?? ''), lastModified: Number(f.lastModified) || Date.now() }))
        }
        return dt
    }
    const dragMouse = (d: any) => ({
        clientX: Number(d.x) || 0,
        clientY: Number(d.y) || 0,
        screenX: Number(d.x) || 0,
        screenY: Number(d.y) || 0,
        altKey: !!d.altKey,
        ctrlKey: !!d.ctrlKey,
        shiftKey: !!d.shiftKey,
        metaKey: !!d.metaKey,
    })
    // True when the plugin took the event, as a drop area does with preventDefault.
    const dispatchDrag = (type: string, target: Element, d: any, dataTransfer: DataTransfer) => !target.dispatchEvent(new DragEvent(type, {
        bubbles: true,
        cancelable: type !== 'dragleave',
        composed: true,
        dataTransfer,
        ...dragMouse(d),
    }))
    // Something the plugin's own window started to drag, with the data it gave it.
    let innerDrag: { data: DataTransfer; taken: boolean } | null = null
    const replayInnerDrag = (type: string, target: Element, d: any) => {
        if (type === 'dragstart') {
            const data = new DataTransfer()
            innerDrag = dispatchDrag(type, target, d, data) ? null : { data, taken: false }
            return
        }
        const drag = innerDrag
        if (!drag) return
        if (type === 'drop') {
            dispatchDrag(drag.taken ? 'drop' : 'dragleave', target, d, drag.data)
            return
        }
        const taken = dispatchDrag(type, target, d, drag.data)
        if (type === 'dragover') drag.taken = taken
        else if (type === 'dragend') innerDrag = null
    }
    // What the browser does with pasted text when the plugin leaves it alone.
    const insertPasted = (target: any, text: string, html: string) => {
        if (isTextField(target)) {
            if (target.readOnly || target.disabled) return
            const line = target.localName === 'input' ? text.replace(/[\r\n]+/g, '') : text.replace(/\r\n?/g, '\n')
            try { target.setRangeText(line, target.selectionStart, target.selectionEnd, 'end') } catch {
                setNative(target, 'value', line) // types without a caret
            }
            target.dispatchEvent(new InputEvent('input', { bubbles: true, composed: true, inputType: 'insertFromPaste', data: line }))
        } else if (target.isContentEditable) {
            if (html) origExec?.('insertHTML', false, html)
            else origExec?.('insertText', false, text)
        }
    }
    const replayPaste = (target: any, d: any, data: DataTransfer) => {
        const text = typeof d.text === 'string' ? d.text : ''
        const html = typeof d.html === 'string' ? d.html : ''
        if (text) data.setData('text/plain', text)
        if (html) data.setData('text/html', html)
        const free = target.dispatchEvent(new ClipboardEvent('paste', { bubbles: true, cancelable: true, composed: true, clipboardData: data }))
        if (free && (text || html)) insertPasted(target, text, html)
        checkPropsSoon()
    }
    const receiveFiles = (d: any) => {
        if (d.paste) {
            const target = mirror.nodeOf.get(d.paste.target) as Element | undefined
            if (live && Array.isArray(d.files)) replayPaste(target ?? document.body, d.paste, filesOf(d.files))
            return
        }
        if (d.drop) {
            const target = mirror.nodeOf.get(d.drop.target) as Element | undefined
            if (!live || !target || !Array.isArray(d.files)) return
            const dt = filesOf(d.files)
            // A browser drops only where dragover was taken.
            if (dispatchDrag('dragover', target, d.drop, dt)) dispatchDrag('drop', target, d.drop, dt)
            else dispatchDrag('dragleave', target, d.drop, dt)
            return
        }
        const input = pickers.get(d.reqId)
        pickers.delete(d.reqId)
        if (!input) return
        if (!Array.isArray(d.files)) {
            input.dispatchEvent(new Event('cancel', { bubbles: false }))
            return
        }
        input.files = filesOf(d.files).files
        input.dispatchEvent(new Event('input', { bubbles: true }))
        input.dispatchEvent(new Event('change', { bubbles: true }))
    }

    // ---- replaying the phone's input ----
    // The element's own prototype setter: frameworks like React watch the
    // instance property and would take a plain assignment as their own.
    const setNative = (el: any, prop: string, value: unknown) => {
        for (let proto = Object.getPrototypeOf(el); proto; proto = Object.getPrototypeOf(proto)) {
            const desc = Object.getOwnPropertyDescriptor(proto, prop)
            if (desc?.set) {
                desc.set.call(el, value)
                return
            }
        }
        el[prop] = value
    }

    // Replayed pointers are not real ones here, so capturing them would throw;
    // capture is kept here instead and later pointer events go to that element.
    const captured = new Map<number, Element>()
    const origSetCapture = Element.prototype.setPointerCapture
    const origReleaseCapture = Element.prototype.releasePointerCapture
    const origHasCapture = Element.prototype.hasPointerCapture
    Element.prototype.setPointerCapture = function (this: Element, id: number) {
        captured.set(id, this)
        try { origSetCapture.call(this, id) } catch {}
    }
    Element.prototype.releasePointerCapture = function (this: Element, id: number) {
        if (captured.get(id) === this) captured.delete(id)
        try { origReleaseCapture.call(this, id) } catch {}
    }
    Element.prototype.hasPointerCapture = function (this: Element, id: number) {
        if (captured.get(id) === this) return true
        try { return origHasCapture.call(this, id) } catch { return false }
    }

    // Prevent unhandled form submissions from navigating the sandboxed plugin
    // iframe. Both the mirrored client iframe and this V3 iframe omit
    // allow-forms, so Chromium silently blocks native submit and requestSubmit()
    // without throwing. Track actual submit/invalid events in capture phase and
    // fall back to SubmitEvent after validation only for relayed interactions.
    const IMPLICIT_INPUTS = new Set([
        'text', 'search', 'url', 'tel', 'email', 'password',
        'date', 'month', 'week', 'time', 'datetime-local', 'number',
    ])
    const isSubmitter = (el: Element | null): el is HTMLButtonElement | HTMLInputElement =>
        (el instanceof HTMLButtonElement && el.type === 'submit') ||
        (el instanceof HTMLInputElement && (el.type === 'submit' || el.type === 'image'))
    const isDisabled = (el: Element) =>
        (el as HTMLButtonElement).disabled || el.matches(':disabled')
    const isImplicitInput = (el: Element | null): el is HTMLInputElement =>
        el instanceof HTMLInputElement && IMPLICIT_INPUTS.has(el.type)
    const defaultSubmitterOf = (form: HTMLFormElement): HTMLButtonElement | HTMLInputElement | null => {
        const root = form.getRootNode()
        const scope: ParentNode = root instanceof Document || root instanceof ShadowRoot ? root : document
        for (const el of Array.from(scope.querySelectorAll('button, input[type="submit" i], input[type="image" i]'))) {
            if (isSubmitter(el) && el.form === form) return el
        }
        return null
    }
    const implicitInputCount = (form: HTMLFormElement) => {
        let count = 0
        for (const el of Array.from(form.elements)) {
            if (isImplicitInput(el)) count++
        }
        return count
    }

    const mirroredLength = new WeakMap<Element, { value: string; tooShort: boolean; tooLong: boolean }>()
    const validateForm = (form: HTMLFormElement): boolean => {
        const nativeInvalid = new Set<Element>()
        const onInvalid = (e: Event) => {
            if (e.target instanceof Element) nativeInvalid.add(e.target)
        }
        window.addEventListener('invalid', onInvalid, { capture: true })
        let valid = true
        try {
            valid = form.reportValidity()
        } finally {
            window.removeEventListener('invalid', onInvalid, { capture: true })
        }
        for (const el of Array.from(form.elements)) {
            if (nativeInvalid.has(el)) continue
            const entry = mirroredLength.get(el)
            if (!entry) continue
            if (!(el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement) || el.value !== entry.value) {
                mirroredLength.delete(el)
                continue
            }
            if (isDisabled(el) || el.readOnly || el.closest('datalist')) continue
            const len = el.value.length
            const tooShort = entry.tooShort && len > 0 && el.minLength > 0 && len < el.minLength
            const tooLong = entry.tooLong && el.maxLength >= 0 && len > el.maxLength
            if ((tooShort || tooLong) && el.checkValidity()) {
                el.dispatchEvent(new Event('invalid', { bubbles: false, cancelable: true }))
                valid = false
            }
        }
        return valid
    }

    let watchedForm: HTMLFormElement | null = null
    let watchedHandled = false
    let handledSubmitForm: HTMLFormElement | null = null
    let suppressedSyntheticClick: HTMLElement | null = null

    window.addEventListener('submit', (e) => {
        if (watchedForm && e.target === watchedForm) watchedHandled = true
    }, { capture: true })
    window.addEventListener('invalid', (e) => {
        if (watchedForm && e.target instanceof Element && (e.target as HTMLInputElement).form === watchedForm) {
            watchedHandled = true
        }
    }, { capture: true })
    window.addEventListener('submit', (e) => {
        if (!e.defaultPrevented) e.preventDefault()
    })
    window.addEventListener('reset', (e) => {
        if (!(e.target instanceof HTMLFormElement)) return
        for (const el of Array.from(e.target.elements)) mirroredLength.delete(el)
    }, { capture: true })

    const submitForm = (form: HTMLFormElement, submitter: HTMLButtonElement | HTMLInputElement | null) => {
        if (!form.isConnected) return
        if (submitter && (!isSubmitter(submitter) || submitter.form !== form)) submitter = null
        if (!(form.noValidate || submitter?.formNoValidate) && !validateForm(form)) return
        const prevForm = watchedForm
        const prevHandled = watchedHandled
        watchedForm = form
        watchedHandled = false
        try {
            try {
                if (submitter) form.requestSubmit(submitter)
                else form.requestSubmit()
            } catch {}
            if (!watchedHandled) {
                form.dispatchEvent(new SubmitEvent('submit', {
                    bubbles: true,
                    cancelable: true,
                    submitter: submitter ?? null,
                }))
            }
        } finally {
            watchedForm = prevForm
            watchedHandled = prevHandled
        }
    }

    const dispatchClick = (dest: Element, init: MouseEventInit) => {
        const candidate = (init.button ?? 0) === 0 ? dest.closest('button, input') : null
        const submitter = isSubmitter(candidate) && !isDisabled(candidate) ? candidate : null
        const preForm = submitter?.form ?? null
        const prevForm = watchedForm
        const prevHandled = watchedHandled
        watchedForm = preForm
        watchedHandled = false
        let clickEv: MouseEvent
        let handled = false
        try {
            clickEv = new MouseEvent('click', init)
            dest.dispatchEvent(clickEv)
        } finally {
            handled = watchedHandled
            watchedForm = prevForm
            watchedHandled = prevHandled
        }
        if (preForm) handledSubmitForm = preForm
        if (!submitter || clickEv.defaultPrevented || handled) return
        if (!isSubmitter(submitter) || isDisabled(submitter)) return
        const form = submitter.form
        if (!form) return
        handledSubmitForm = form
        submitForm(form, submitter)
    }

    const replay = (d: any) => {
        const type = d.evType
        const target: any = (typeof d.target === 'string' && mirror.nodeOf.get(d.target)) || document.body
        if (type === 'focus' || type === 'blur') {
            if (keepFocus) return
            if (typeof d.target === 'string' && target !== document.body) moveFocus(target, type === 'focus')
            if (type === 'focus') applySelection(d.sel)
            return
        }
        if (type === 'select') {
            applySelection(d.sel)
            return
        }
        // Typed text comes first: setting it moves the caret.
        if (type !== 'input') applySelection(d.sel)
        if (type === 'paste') {
            replayPaste(target, d, new DataTransfer())
            return
        }
        const mods = { altKey: !!d.altKey, ctrlKey: !!d.ctrlKey, shiftKey: !!d.shiftKey, metaKey: !!d.metaKey }
        if (type !== 'submit' && type !== 'input' && type !== 'change' && type !== 'click' && type !== 'keyup' && !type.endsWith('move')) {
            handledSubmitForm = null
        }
        if (type !== 'input' && type !== 'change' && type !== 'click' && type !== 'keydown' && type !== 'keyup' && type !== 'scroll' && !type.endsWith('move')) {
            suppressedSyntheticClick = null
        }
        if (type === 'cancel') {
            if (target.localName !== 'dialog' || !target.open) return
            if (typeof target.requestClose === 'function') target.requestClose()
            else if (target.dispatchEvent(new Event('cancel', { cancelable: true }))) target.close()
            return
        }
        if (type === 'submit') {
            suppressedSyntheticClick = null
            const form: HTMLFormElement | null = target instanceof HTMLFormElement ? target : target?.closest?.('form') ?? null
            if (!form) return
            if (handledSubmitForm === form) {
                handledSubmitForm = null
                return
            }
            const rawSubmitter = typeof d.submitter === 'string' ? mirror.nodeOf.get(d.submitter) : null
            const submitter = rawSubmitter instanceof Element && isSubmitter(rawSubmitter) ? rawSubmitter : null
            if (submitter && isDisabled(submitter)) return
            submitForm(form, submitter)
            return
        }
        if (type === 'scroll') {
            const el: any = scrollElOf(typeof d.target === 'string' ? d.target : 'doc')
            if (!el) return
            const top = Number(d.top) || 0
            const left = Number(d.left) || 0
            fromPhone.set(el, { top, left })
            // At once, also under CSS scroll-behavior: smooth.
            if (typeof el.scrollTo === 'function') el.scrollTo({ top, left, behavior: 'instant' })
            else { el.scrollTop = top; el.scrollLeft = left }
            return
        }
        if (type === 'input' || type === 'change') {
            if (target.type === 'file') return
            if ((target.type === 'checkbox' || target.type === 'radio') && typeof d.checked === 'boolean') {
                setNative(target, 'checked', d.checked)
            } else if (typeof d.value === 'string' && 'value' in target) {
                setNative(target, 'value', d.value)
                if (d.tooShort || d.tooLong) {
                    mirroredLength.set(target, {
                        value: String(target.value ?? ''),
                        tooShort: !!d.tooShort,
                        tooLong: !!d.tooLong,
                    })
                } else {
                    mirroredLength.delete(target)
                }
            }
            if (typeof d.target === 'string') sentProps.set(d.target, propOf(target))
            if (typeof d.n === 'number') lastEdit = d.n
            applySelection(d.sel)
            // A real input event leaves a shadow tree; change does not.
            target.dispatchEvent(type === 'input' && typeof InputEvent !== 'undefined'
                ? new InputEvent('input', {
                    bubbles: true,
                    composed: true,
                    inputType: typeof d.inputType === 'string' ? d.inputType : '',
                    data: typeof d.data === 'string' ? d.data : null,
                })
                : new Event(type, { bubbles: true, composed: type === 'input' }))
            return
        }
        if (type === 'keydown' || type === 'keyup') {
            const key = String(d.key ?? '')
            if (type === 'keydown' || key !== ' ') {
                suppressedSyntheticClick = null
                handledSubmitForm = null
            }
            const isEnter = type === 'keydown' && !d.isComposing && key === 'Enter' && !d.altKey && !d.ctrlKey && !d.metaKey
            const preForm = isEnter && isImplicitInput(target) && target.isConnected && !isDisabled(target) ? target.form : null
            const preBtn = preForm?.isConnected ? defaultSubmitterOf(preForm) : null
            const prevForm = watchedForm
            const prevHandled = watchedHandled
            if (preForm) {
                watchedForm = preForm
                watchedHandled = false
            }
            const keyEv = new KeyboardEvent(type, {
                bubbles: true,
                cancelable: true,
                composed: true,
                key,
                code: String(d.code ?? ''),
                repeat: !!d.repeat,
                isComposing: !!d.isComposing,
                ...mods,
            })
            let handled = false
            try {
                target.dispatchEvent(keyEv)
            } finally {
                if (preForm) {
                    handled = watchedHandled
                    watchedForm = prevForm
                    watchedHandled = prevHandled
                }
            }
            if (type === 'keydown' && !d.isComposing) {
                if (preForm) {
                    if (preBtn && !isDisabled(preBtn)) suppressedSyntheticClick = preBtn
                    handledSubmitForm = preForm
                }
                if (isEnter && isImplicitInput(target) && target.isConnected && !isDisabled(target)) {
                    const form = target.form
                    if (form?.isConnected) {
                        const btn = defaultSubmitterOf(form)
                        if (btn && !isDisabled(btn)) suppressedSyntheticClick = btn
                        handledSubmitForm = form
                        if (!keyEv.defaultPrevented && !d.repeat && !handled) {
                            if (btn) {
                                if (!isDisabled(btn)) {
                                    dispatchClick(btn, {
                                        bubbles: true,
                                        cancelable: true,
                                        composed: true,
                                        button: 0,
                                        buttons: 0,
                                        detail: 0,
                                        ...mods,
                                    })
                                }
                            } else if (implicitInputCount(form) <= 1) {
                                submitForm(form, null)
                            }
                        }
                    }
                } else if (keyEv.defaultPrevented && (key === 'Enter' || key === ' ') && target instanceof HTMLElement) {
                    const btn = target.closest('button, input')
                    if (btn instanceof HTMLElement && (isSubmitter(btn) || btn.localName === 'button')) {
                        suppressedSyntheticClick = btn
                    }
                }
            }
            return
        }
        if (type.startsWith('touch')) {
            try {
                const toTouch = (t: any) => new Touch({
                    identifier: Number(t.id) || 0,
                    target: (typeof t.target === 'string' && mirror.nodeOf.get(t.target)) || target,
                    clientX: Number(t.x) || 0,
                    clientY: Number(t.y) || 0,
                    screenX: Number(t.x) || 0,
                    screenY: Number(t.y) || 0,
                    pageX: Number(t.x) || 0,
                    pageY: Number(t.y) || 0,
                })
                const touches = (d.touches ?? []).map(toTouch)
                const changed = (d.changed ?? []).map(toTouch)
                target.dispatchEvent(new TouchEvent(type, {
                    bubbles: true,
                    cancelable: true,
                    composed: true,
                    touches,
                    targetTouches: touches.filter((t: Touch) => t.target === target),
                    changedTouches: changed,
                    ...mods,
                }))
            } catch {}
            return
        }
        if (d.own && (type.startsWith('drag') || type === 'drop')) {
            replayInnerDrag(type, target, d)
            return
        }
        if (type.startsWith('drag')) {
            // The files come with the drop; until then only their types are known.
            const types = Array.isArray(d.fileTypes) ? d.fileTypes : []
            dispatchDrag(type, target, d, filesOf(types.map((t: unknown) => ({ name: '', type: t }))))
            return
        }
        // A file input taps open the phone's picker.
        if (type === 'click' && target.type === 'file' && target.localName === 'input') {
            requestFiles(target)
            return
        }
        const pointerId = Number(d.pointerId) || 1
        const init = {
            bubbles: true,
            cancelable: true,
            composed: true,
            clientX: Number(d.x) || 0,
            clientY: Number(d.y) || 0,
            screenX: Number(d.x) || 0,
            screenY: Number(d.y) || 0,
            button: type.endsWith('move') ? -1 : (Number(d.button) || 0),
            buttons: Number(d.buttons) || 0,
            detail: typeof d.detail === 'number' ? d.detail : 0,
            pointerId,
            pointerType: typeof d.pointerType === 'string' ? d.pointerType : 'mouse',
            isPrimary: true,
            ...mods,
        }
        if (type === 'wheel') {
            const taken = !target.dispatchEvent(new WheelEvent('wheel', {
                ...init,
                deltaX: Number(d.deltaX) || 0,
                deltaY: Number(d.deltaY) || 0,
                deltaMode: Number(d.deltaMode) || 0,
            }))
            // The phone scrolls by itself unless the plugin uses the wheel here.
            if (taken !== !!d.taken && typeof d.target === 'string') postJson({ kind: 'wheel-taken', id: d.target, taken })
            return
        }
        if (type.endsWith('over') || type.endsWith('out')) {
            const related: any = typeof d.related === 'string' ? mirror.nodeOf.get(d.related) ?? null : null
            const kind = type.startsWith('pointer') ? 'pointer' : 'mouse'
            const make = (name: string, bubbles: boolean) => {
                const all = { ...init, bubbles, cancelable: bubbles, relatedTarget: related, button: kind === 'pointer' ? -1 : 0 }
                return kind === 'pointer' ? new PointerEvent(name, all) : new MouseEvent(name, all)
            }
            target.dispatchEvent(make(type, true))
            // Enter and leave come once for each element whose edge was crossed.
            const crossed: Element[] = []
            for (let n: any = target; n && !(related && n.contains(related)); n = n.parentNode ?? n.host) {
                if (n.nodeType === 1) crossed.push(n)
            }
            if (type.endsWith('over')) for (const el of crossed.reverse()) el.dispatchEvent(make(`${kind}enter`, false))
            else for (const el of crossed) el.dispatchEvent(make(`${kind}leave`, false))
            return
        }
        const isPointer = type.startsWith('pointer') || type === 'gotpointercapture' || type === 'lostpointercapture'
        const dest = (isPointer && captured.get(pointerId)) || target
        if (type === 'click') {
            const pendingSynthetic = suppressedSyntheticClick
            suppressedSyntheticClick = null
            if (pendingSynthetic && d.detail === 0 && (dest === pendingSynthetic || pendingSynthetic.contains(dest))) {
                return
            }
            handledSubmitForm = null
            dispatchClick(dest, init)
            if ((target.type === 'checkbox' || target.type === 'radio') && typeof d.target === 'string') {
                sentProps.set(d.target, propOf(target))
            }
        } else {
            const went = dest.dispatchEvent(isPointer ? new PointerEvent(type, init) : new MouseEvent(type, init))
            if (type === 'mousedown') afterMousedown(target, d.target, !went)
            else if (type === 'mouseup') keepFocus = false
        }
        if (type === 'pointerup' || type === 'pointercancel') captured.delete(pointerId)
    }

    window.addEventListener('message', (e) => {
        if (e.source !== window.parent) return
        const d = e.data
        if (!d || d.type !== 'PUI_FRAME_IN') return
        if (d.kind === 'open') {
            live = true
            handledSubmitForm = null
            suppressedSyntheticClick = null
            // What was typed into the plugin's own elements stays.
            mirror.adoptRemote()
            mirror.resetForNewRemote()
            lastEdit = 0
            lastSelection = 'null'
            innerDrag = null
            sentProps = new Map()
            canvasEpoch++ // a new phone window: every canvas again
            sendBatch(mirror.snapshot())
            if (wanted.size) sendWants()
            checkProps()
        } else if (d.kind === 'close') {
            live = false
            handledSubmitForm = null
            suppressedSyntheticClick = null
            for (const input of pickers.values()) {
                input.dispatchEvent(new Event('cancel', { bubbles: false }))
            }
            pickers.clear()
        } else if (d.kind === 'ev') {
            mirror.flush()
            replay(d)
            if (!String(d.evType).endsWith('move') && d.evType !== 'scroll') checkPropsSoon()
        } else if (d.kind === 'dom') {
            // Text the user typed into an editable element.
            mirror.flush()
            if (d.batch) mirror.applyRemote(d.batch)
        } else if (d.kind === 'file-taken') {
            const state = sending.get(d.reqId)
            if (state) {
                state.taken++
                state.wake()
            }
        } else if (d.kind === 'media-source') {
            // A phone that connected later asks for one it never got.
            for (const [src, source] of mediaSources) {
                if (source === d.source) postJson({ kind: 'media-source', source, src }, true)
            }
        } else if (d.kind === 'files') {
            mirror.flush()
            receiveFiles(d)
        } else if (d.kind === 'device') {
            device = d.device ?? null
        }
    })
}

let guestSource: string | null = null

export function frameMirrorScript(device: PhoneDevice | null): string {
    guestSource ??= `(${frameGuest.toString()})(${DomMirror.toString()}, `
    return `;${guestSource}${JSON.stringify(device).replace(/</g, '\\u003c')});`
}
