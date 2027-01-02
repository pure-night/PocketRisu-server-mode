// Core side of the plugin UI relay (experiment).
//
// V3 plugins in the core get a "shadow" copy of the phone's document as their
// root document. The phone keeps it current; whatever a plugin changes in it
// is sent back and applied on the phone. Clicks arrive with the state of the
// screen at that moment (pressed/hovered elements, positions), because the
// shadow is not rendered and cannot answer those questions itself.

import { DomMirror, type DomBatch } from 'src/ts/plugins/apiV3/domSync'
import type { DisplayTarget } from './chatDisplay.svelte'
import { unpackBatch } from './sharedNodes'
import { ReceivedTexts, SentTexts } from './sharedTexts'
import { syncSafeLocalStorage } from 'src/ts/plugins/pluginSafeClass'
import { providerSnapshot } from 'src/ts/plugins/pluginProviders.svelte'
import { createCoreCallHost, type CoreCallHandler } from './coreCallHost'
import { isJobCallPending, runFromPhone } from './phoneCall'
import type { PhoneDevice } from 'src/ts/plugins/apiV3/frameMirror'
import { readPersistentJson, writePersistentJson } from 'src/ts/storage/persistentKv'
import { additionalChatMenu, additionalFloatingActionButtons, additionalHamburgerMenu, additionalSettingsMenu, chatPanelStore, DBState, type MenuDef } from 'src/ts/stores.svelte'

type PhoneContext = { chaId: string; chatId: string }

const PSEUDO_ATTRS = { active: 'x-rs-active', hover: 'x-rs-hover', focus: 'x-rs-focus' } as const
const PSEUDO_ATTR_RE = / x-rs-(?:active|hover|focus)=""/g

let shadowDoc: Document | null = null
let mirror: DomMirror | null = null
let sender: ((msg: Record<string, unknown>) => void) | null = null
// No report yet (headless use) differs from an explicit selection clear.
let phoneContext: PhoneContext | null | undefined
let phoneConnected = false
let resyncAsked = false
let phoneSession = ''
const sentTexts = new SentTexts()
const receivedTexts = new ReceivedTexts()
let coreJobChat: () => string | null = () => null
let displayRunner: ((data: string) => Promise<string>) | null = null
let displayLookup: ((target: DisplayTarget, input: string) => Promise<string | null>) | null = null
let serverScreen: HTMLElement | null = null
let offlineScreen: HTMLElement | null = null
const rects = new Map<string, DOMRect>()

// Plugins turn server paths like /api/asset/... into full URLs on the core's
// own internal address, which the phone cannot reach. Sent as paths instead,
// they resolve against whatever address the phone uses.
function toPhoneUrls(msg: Record<string, unknown>): Record<string, unknown> {
    const origin = globalThis.location?.origin
    if (!origin || !origin.startsWith('http')) return msg
    const json = JSON.stringify(msg)
    if (!json.includes(origin + '/')) return msg
    return JSON.parse(json.split(origin + '/').join('/'))
}

function send(msg: Record<string, unknown>) {
    sender?.(toPhoneUrls({ type: 'pui', ...msg }))
}

export function setPluginUiSender(fn: ((msg: Record<string, unknown>) => void) | null) {
    sender = fn
}

export function setPluginUiCoreJobChat(fn: () => string | null) {
    coreJobChat = fn
}

const callHost = createCoreCallHost((msg) => send(msg))
export function setCoreCallHandler(name: string, handler: CoreCallHandler) {
    callHost.handle(name, handler)
}

export function setPluginUiDisplayRunner(fn: (data: string) => Promise<string>) {
    displayRunner = fn
}

export function setPluginUiDisplayLookup(fn: typeof displayLookup) {
    displayLookup = fn
}

// Keep SafeDocument and its listeners alive. The offline view never belongs
// to the mirror protocol, and is removed before the next device snapshot.
export function setServerChatScreen(screen: HTMLElement | null) {
    serverScreen = screen
    if (phoneConnected) return
    offlineScreen?.remove()
    offlineScreen = null
    if (!screen) return
    const doc = getPluginShadowDocument()
    offlineScreen = doc.importNode(screen, true)
    doc.body.appendChild(offlineScreen)
}

export function getPluginShadowDocument(): Document {
    if (!shadowDoc) {
        // Plugins read the page title to tell which app they run in (same as index.html).
        shadowDoc = document.implementation.createHTMLDocument('PocketRisu')
        mirror = new DomMirror({
            doc: shadowDoc,
            prefix: 's',
            skipElement: el => el === offlineScreen,
            send: (batch) => {
                if (phoneConnected) send({ op: 'batch', batch })
            },
            skipAttr: (name) => name.startsWith('x-rs-'),
            styleText: true,
            sanitize: false,
            flushDelayMs: 30,
        })
        mirror.start()
    }
    return shadowDoc
}

export function isPluginShadowNode(node: Node): boolean {
    return !!shadowDoc && node.ownerDocument === shadowDoc
}

export function phoneElementCommand(node: Element, command: 'focus' | 'scrollIntoView', options?: boolean | ScrollIntoViewOptions) {
    if (!phoneConnected || !mirror || !node.isConnected) return
    // A newly inserted element gets its ID when the parent is flushed.
    mirror.flush()
    const id = mirror.getId(node)
    if (id) send({ op: 'element', session: phoneSession, id, command, options })
}

let rootKeyEvents = new Set<string>()
export function setRootKeyEvents(types: string[]) {
    rootKeyEvents = new Set(types)
    if (phoneConnected) send({ op: 'root-keys', session: phoneSession, types: [...rootKeyEvents] })
}

let providersDirty = true
export function providerListChanged() {
    providersDirty = true
}

// The shadow is never rendered, so :active/:hover/:focus are answered from the
// state the phone reported with the last event.
export function rewritePseudoSelector(selector: string): string {
    return selector
        .replace(/:focus-within(?![\w-])/g, `:has([${PSEUDO_ATTRS.focus}])`)
        .replace(/:focus-visible(?![\w-])/g, `[${PSEUDO_ATTRS.focus}]`)
        .replace(/:focus(?![\w-])/g, `[${PSEUDO_ATTRS.focus}]`)
        .replace(/:active(?![\w-])/g, `[${PSEUDO_ATTRS.active}]`)
        .replace(/:hover(?![\w-])/g, `[${PSEUDO_ATTRS.hover}]`)
}

export function stripPseudoAttrs(html: string): string {
    return html.replace(PSEUDO_ATTR_RE, '')
}

export function shadowRect(node: Node): DOMRect {
    const id = mirror?.getId(node)
    return (id && rects.get(id)) || new DOMRect(0, 0, 0, 0)
}

// Layout happens on the phone, so positions are asked of it; the last known
// one is the answer when there is no phone or it does not reply in time.
const RECT_TIMEOUT_MS = 1500
let rectSeq = 0
const pendingRects = new Map<number, () => void>()
let rectBatch: { ids: Set<string>; done: Promise<void> } | null = null

export async function phoneRect(node: Node): Promise<DOMRect> {
    const id = mirror?.getId(node)
    if (!id || !phoneConnected) return shadowRect(node)
    if (!rectBatch) {
        const ids = new Set<string>()
        const done = new Promise<void>((resolve) => {
            // Questions asked together go out as one.
            queueMicrotask(() => {
                rectBatch = null
                const reqId = ++rectSeq
                const finish = () => {
                    clearTimeout(timer)
                    pendingRects.delete(reqId)
                    resolve()
                }
                const timer = setTimeout(finish, RECT_TIMEOUT_MS)
                pendingRects.set(reqId, finish)
                // Elements just added here must reach the phone first.
                mirror?.flush()
                send({ op: 'rects', reqId, ids: [...ids] })
            })
        })
        rectBatch = { ids, done }
    }
    rectBatch.ids.add(id)
    await rectBatch.done
    return shadowRect(node)
}

// Messages of the open chat that plugins could not draw because the core was
// working on another chat. The phone draws them again once that is over.
let displayDeferred = false

export function resumeDeferredDisplay() {
    if (!displayDeferred || isCoreJobActive()) return
    displayDeferred = false
    if (phoneConnected) send({ op: 'display-ready' })
}

export function isCoreJobActive(): boolean {
    return coreJobChat() !== null
}

// forJob: asked by a hook the running reply waits for.
export function getPinnedPhoneIndices(forJob = true) {
    if (phoneContext === undefined || (forJob && isCoreJobActive())) return null
    if (phoneContext === null) return { charIdx: -1, chatIdx: -1 }
    const { chaId, chatId } = phoneContext
    const chars = DBState.db.characters
    const charIdx = chars.findIndex(c => c?.chaId === chaId)
    const chatIdx = chars[charIdx]?.chats?.findIndex(c => c?.id === chatId) ?? -1
    if (chatIdx < 0) throw new Error('Plugin UI chat is no longer available')
    return { charIdx, chatIdx }
}

const pseudoNodes: Record<'active' | 'hover' | 'focus', Element[]> = { active: [], hover: [], focus: [] }

function setPseudo(kind: 'active' | 'hover' | 'focus', ids: unknown) {
    for (const el of pseudoNodes[kind]) el.removeAttribute(PSEUDO_ATTRS[kind])
    pseudoNodes[kind] = []
    if (!Array.isArray(ids)) return
    for (const id of ids) {
        const el = mirror?.nodeOf.get(String(id))
        if (el && el.nodeType === Node.ELEMENT_NODE) {
            ;(el as Element).setAttribute(PSEUDO_ATTRS[kind], '')
            pseudoNodes[kind].push(el as Element)
        }
    }
}

// Plugins check :active from their press handlers (Asset Maid tests it on
// mousedown and compares on click), but on the phone the press is over a few
// ms later, before those handlers ask. So the pressed state stays until the
// plugins' handlers for this press have finished, at most ACTIVE_HOLD_MAX_MS.
const ACTIVE_HOLD_MAX_MS = 1500
// The click follows the release in its own message; its handlers count too.
const RELEASE_GRACE_MS = 100
const pendingPressHandlers = new Set<Promise<unknown>>()
let pressing = false
let releaseSeen = false
let graceTimer: ReturnType<typeof setTimeout> | null = null
let maxHoldTimer: ReturnType<typeof setTimeout> | null = null

function clearHoldTimers() {
    if (graceTimer !== null) clearTimeout(graceTimer)
    if (maxHoldTimer !== null) clearTimeout(maxHoldTimer)
    graceTimer = null
    maxHoldTimer = null
}

function endPress() {
    if (!pressing) return
    clearHoldTimers()
    pressing = false
    releaseSeen = false
    pendingPressHandlers.clear()
    setPseudo('active', [])
}

function tryEndPress() {
    if (pressing && releaseSeen && graceTimer === null && pendingPressHandlers.size === 0) endPress()
}

// Called with what a plugin's press/click listener returned: a promise that
// settles when the plugin's handler has finished.
export function notePluginPressHandler(result: unknown) {
    if (!pressing || !result || typeof (result as Promise<unknown>).then !== 'function') return
    const p = Promise.resolve(result).catch(() => {})
    pendingPressHandlers.add(p)
    p.then(() => {
        pendingPressHandlers.delete(p)
        tryEndPress()
    })
}

function applyPseudo(ev: any) {
    const type = ev.evType
    setPseudo('hover', ev.hover)
    setPseudo('focus', ev.focus)
    if (type === 'pointerdown' || type === 'mousedown') {
        // mousedown follows pointerdown with the same state; keep the first.
        if (type === 'pointerdown' || !pressing) {
            endPress()
            setPseudo('active', ev.active)
            pressing = true
        } else if (pseudoNodes.active.length === 0) {
            // A touch's pointerdown comes before the phone marks anything
            // :active; its mousedown, sent after the finger lifts, has it.
            setPseudo('active', ev.active)
        }
    } else if ((type === 'pointerup' || type === 'mouseup' || type === 'pointercancel') && pressing && !releaseSeen) {
        releaseSeen = true
        graceTimer = setTimeout(() => {
            graceTimer = null
            tryEndPress()
        }, RELEASE_GRACE_MS)
        maxHoldTimer = setTimeout(() => endPress(), ACTIVE_HOLD_MAX_MS)
    }
}

// The core keeps chats it is not working on unloaded; plugins asked about the
// chat open on the phone need its messages, so the runner loads it.
let contextHandler: ((ctx: PhoneContext, prev: PhoneContext | null) => Promise<unknown> | void) | null = null
let ctxReady: Promise<unknown> = Promise.resolve()
export function setPluginUiContextHandler(fn: typeof contextHandler) {
    contextHandler = fn
}


function dispatchPhoneEvent(ev: any) {
    const type = ev.evType
    if (!mirror || !shadowDoc || typeof type !== 'string') return
    if (type === 'keydown' || type === 'keyup' || type === 'keypress') {
        const target = mirror.nodeOf.get(ev.target)
        if (!phoneConnected || ev.session !== phoneSession || !rootKeyEvents.has(type) || !target?.isConnected) return
        setPseudo('focus', ev.focus)
        target.dispatchEvent(new KeyboardEvent(type, {
            bubbles: true, cancelable: true, key: ev.key, code: ev.code, repeat: !!ev.repeat,
            altKey: !!ev.altKey, ctrlKey: !!ev.ctrlKey, shiftKey: !!ev.shiftKey, metaKey: !!ev.metaKey,
        }))
        return
    }
    if (ev.rects && typeof ev.rects === 'object') {
        for (const [id, r] of Object.entries(ev.rects as Record<string, number[]>)) {
            if (Array.isArray(r) && r.length === 4) rects.set(id, new DOMRect(r[0], r[1], r[2], r[3]))
        }
    }
    const target = (typeof ev.target === 'string' && mirror.nodeOf.get(ev.target)) || shadowDoc.body
    if (type === 'scroll') {
        // Scroll events do not bubble; a document scroll is seen by both.
        target.dispatchEvent(new Event('scroll', { bubbles: false }))
        if (target === shadowDoc.body) shadowDoc.dispatchEvent(new Event('scroll', { bubbles: false }))
        return
    }
    if (!type.endsWith('move')) applyPseudo(ev)
    const init: PointerEventInit = {
        bubbles: true,
        cancelable: true,
        composed: true,
        clientX: Number(ev.x) || 0,
        clientY: Number(ev.y) || 0,
        screenX: Number(ev.x) || 0,
        screenY: Number(ev.y) || 0,
        button: type.endsWith('move') ? -1 : (Number(ev.button) || 0),
        buttons: Number(ev.buttons) || 0,
        pointerId: Number(ev.pointerId) || 1,
        altKey: !!ev.altKey,
        ctrlKey: !!ev.ctrlKey,
        shiftKey: !!ev.shiftKey,
        metaKey: !!ev.metaKey,
        pointerType: typeof ev.pointerType === 'string' ? ev.pointerType : 'mouse',
        isPrimary: true,
    }
    const event = type.startsWith('pointer') ? new PointerEvent(type, init) : new MouseEvent(type, init)
    target.dispatchEvent(event)
}

function sendDisplayResult(reqId: unknown, session: string, input: string, result: string | null) {
    if (result === input) send({ op: 'display-result', reqId, session, unchanged: true })
    // A phone that has moved on to a new session drops this answer, so it must
    // not count as a text that phone has.
    else send({ op: 'display-result', reqId, session, data: result !== null && session === phoneSession ? sentTexts.pack(result) : result })
}

function forgetSharedTexts() {
    sentTexts.clear()
    receivedTexts.clear()
}

export function handlePluginUiMessage(msg: any) {
    if (!msg || typeof msg !== 'object') return
    getPluginShadowDocument()
    if (msg.op === 'phone-gone') {
        phoneConnected = false
        phoneSession = ''
        phoneContext = undefined
        callHost.phoneGone()
        resetSentAssets()
        forgetSharedTexts()
        ctxReady = Promise.resolve()
        const old = shadowDoc?.querySelector('.default-chat-screen')
        if (old && old !== offlineScreen && mirror?.getId(old)) old.remove()
        setServerChatScreen(serverScreen)
        endPress()
        pickedFiles.clear()
        for (const finish of [...pendingRects.values()]) finish()
        for (const frame of frames.values()) postToFrame(frame, { kind: 'close' })
        for (const [id, call] of pagePending) {
            pagePending.delete(id)
            call.reject(new Error('The page is not connected'))
        }
        for (const [id, resolve] of pendingAlerts) {
            pendingAlerts.delete(id)
            resolve(null)
        }
        return
    }
    if (msg.op === 'batch' && msg.batch && typeof msg.batch === 'object') {
        if (msg.batch.snap) {
            resyncAsked = false
            offlineScreen?.remove()
            offlineScreen = null
            phoneConnected = true
            phoneSession = typeof msg.session === 'string' ? msg.session : ''
            resetSentAssets()
            forgetSharedTexts()
            mirror!.resetForNewRemote()
            rects.clear()
            // A phone sharing its plugin localStorage for the first time adds
            // values the core has not read yet.
            void syncSafeLocalStorage(false)
            startMenuSync()
            lastMenus = ''
            providersDirty = true
            syncMenus()
            send({ op: 'root-keys', session: phoneSession, types: [...rootKeyEvents] })
            for (const [name, frame] of frames) if (frame.shown) openOnPhone(name, frame)
        }
        const batch = unpackBatch(msg.batch, receivedTexts)
        if (batch) mirror!.applyRemote(batch)
        // The phone counts on something this side does not have: start over,
        // once, with a full picture. (Unconnected, one is on its way already.)
        else if (phoneConnected && !resyncAsked) {
            resyncAsked = true
            send({ op: 'resync', session: phoneSession })
        }
        return
    }
    if (msg.op === 'ev') {
        runFromPhone(() => dispatchPhoneEvent(msg))
        return
    }
    if (msg.op === 'focus') {
        if (phoneConnected && msg.session === phoneSession) setPseudo('focus', msg.focus)
        return
    }
    if (msg.op === 'page-answer') {
        const call = pagePending.get(msg.reqId)
        pagePending.delete(msg.reqId)
        if (typeof msg.error === 'string') call?.reject(new Error(msg.error))
        else call?.resolve(msg.data)
        return
    }
    if (callHost.receive(msg, () => phoneContext ?? null)) return
    if (msg.op === 'menu' && typeof msg.id === 'string') {
        const session = phoneSession
        if (msg.session !== undefined && msg.session !== session) return
        const ready = ctxReady
        void ready.then(() => {
            if (!phoneConnected || session !== phoneSession || ready !== ctxReady) return
            const item = findMenu(msg.id, msg.menu)
            if (!item || (msg.token !== undefined && msg.token !== menuToken(item))) return
            const active = coreJobChat()
            // A plugin busy with that reply would take this for a part of it.
            if (active !== null && phoneContext && active !== phoneContext.chatId && isJobCallPending()) {
                send({ op: 'menu-chat-busy', session })
                return
            }
            return runFromPhone(() => item.callback())
        }, () => {
            if (phoneConnected && session === phoneSession && ready === ctxReady) send({ op: 'menu-chat-failed', session })
        }).catch(err => {
            console.error('[pluginUi] menu callback failed', err)
            if (phoneConnected && session === phoneSession) relayPluginAlert('error', String(err))
        })
        return
    }
    if (msg.op === 'device') {
        setPhoneDevice(msg.device)
        return
    }
    if (typeof msg.op === 'string' && msg.op.startsWith('file-pick') && typeof msg.frame === 'string') {
        receivePickedFiles(msg)
        return
    }
    if (msg.op === 'frame-edit' && typeof msg.frame === 'string') {
        const frame = frames.get(msg.frame)
        if (!frame?.shown || typeof msg.target !== 'string' || !Array.isArray(msg.events) || msg.events.length > 65) return
        for (const event of msg.events) {
            if (event?.evType === 'keydown' || event?.evType === 'keyup' || event?.evType === 'input') {
                postToFrame(frame, { ...event, target: msg.target, kind: 'ev' })
            }
        }
        return
    }
    if (msg.op === 'fev' && typeof msg.frame === 'string') {
        const frame = frames.get(msg.frame)
        if (frame?.shown) postToFrame(frame, { ...msg, kind: 'ev' })
        return
    }
    if (msg.op === 'frame-dom' && typeof msg.frame === 'string') {
        const frame = frames.get(msg.frame)
        if (frame?.shown) postToFrame(frame, { kind: 'dom', batch: msg.batch })
        return
    }
    if ((msg.op === 'file-taken' || msg.op === 'media-source') && typeof msg.frame === 'string') {
        const frame = frames.get(msg.frame)
        if (frame) postToFrame(frame, { kind: msg.op, reqId: msg.reqId, source: msg.source })
        return
    }
    if (msg.op === 'rects-result') {
        if (msg.rects && typeof msg.rects === 'object') {
            for (const [id, r] of Object.entries(msg.rects as Record<string, unknown>)) {
                if (Array.isArray(r) && r.length === 4) rects.set(id, new DOMRect(r[0], r[1], r[2], r[3]))
                else rects.set(id, new DOMRect(0, 0, 0, 0))
            }
        }
        pendingRects.get(msg.reqId)?.()
        return
    }
    if (msg.op === 'alert-result') {
        const resolve = pendingAlerts.get(msg.reqId)
        if (resolve) {
            pendingAlerts.delete(msg.reqId)
            resolve(typeof msg.answer === 'string' ? msg.answer : '')
        }
        return
    }
    if (msg.op === 'ctx') {
        if (msg.clear === true) {
            phoneContext = null
            ctxReady = Promise.resolve()
        } else if (typeof msg.chaId === 'string' && typeof msg.chatId === 'string') {
            const prev = phoneContext
            const ctx = { chaId: msg.chaId, chatId: msg.chatId }
            phoneContext = ctx
            ctxReady = Promise.resolve(contextHandler?.(ctx, prev ?? null))
            void ctxReady.catch(err => console.error('[pluginUi] chat load failed', err))
        }
        return
    }
    if (msg.op === 'display-cache') {
        const { reqId, session } = msg
        const data = receivedTexts.unpack(msg.data)
        const text = receivedTexts.unpack(msg.target?.text)
        const ctx = phoneContext
        const ready = ctxReady
        if (session !== phoneSession || !phoneConnected) return
        if (data === undefined || text === undefined) {
            send({ op: 'display-result', reqId, session, missing: true })
            return
        }
        const target: DisplayTarget = { ...msg.target, text }
        void ready.then(async () => {
            if (ready !== ctxReady || !ctx || session !== phoneSession || ctx.chaId !== target.chaId ||
                ctx.chatId !== target.chatId) return data
            const result = await displayLookup?.(target, data)
            if (ready !== ctxReady || session !== phoneSession) return data
            // No finished picture: the phone draws the message itself.
            return result ?? null
        }).catch(err => {
            console.error('[pluginUi] display lookup failed', err)
            return data
        }).then(result => sendDisplayResult(reqId, session, data, result))
        return
    }
    if (msg.op === 'display') {
        const reqId = msg.reqId
        const run = displayRunner ?? (async (d: string) => d)
        const session = phoneSession
        const data = receivedTexts.unpack(msg.data)
        if (data === undefined) {
            send({ op: 'display-result', session, reqId, missing: true })
            return
        }
        const ctx = phoneContext
        // Draw only once the phone's chat is loaded, or plugins see no messages.
        ctxReady
            .then(() => {
                const active = coreJobChat()
                if (session !== phoneSession || ctx?.chaId !== phoneContext?.chaId || ctx?.chatId !== phoneContext?.chatId) return data
                if (active !== null && active !== ctx?.chatId) {
                    displayDeferred = true
                    return data
                }
                return run(data)
            })
            .then((out) => sendDisplayResult(reqId, session, data, out))
            .catch((err) => {
                console.error('[pluginUi] display callback failed', err)
                sendDisplayResult(reqId, session, data, data)
            })
        return
    }
}

// ---- plugin menus: buttons and settings entries live on the phone, their
// handlers run here ----

const menuStores = (): Record<string, MenuDef[]> => ({
    chat: additionalChatMenu,
    hamburger: additionalHamburgerMenu,
    action: additionalFloatingActionButtons,
    settings: additionalSettingsMenu,
})
let lastMenus = ''
let menuTimer: ReturnType<typeof setInterval> | null = null

const menuTokens = new WeakMap<MenuDef, number>()
let menuSequence = 0
function menuToken(item: MenuDef) {
    if (!menuTokens.has(item)) menuTokens.set(item, ++menuSequence)
    return menuTokens.get(item)
}

function findMenu(id: string, menu?: string): MenuDef | undefined {
    for (const [key, store] of Object.entries(menuStores())) {
        if (menu !== undefined && menu !== key) continue
        const item = store.find((m) => m.id === id)
        if (item) return item
    }
    return undefined
}

function syncMenus() {
    if (!phoneConnected) return
    if (providersDirty) {
        send({ op: 'providers', session: phoneSession, models: providerSnapshot() })
        providersDirty = false
    }
    const menus: Record<string, unknown[]> = {}
    for (const [key, store] of Object.entries(menuStores())) {
        menus[key] = store.map((m) => ({ id: m.id, token: menuToken(m), name: m.name, icon: m.icon, iconType: m.iconType }))
    }
    const panels = chatPanelStore.map((p) => ({ id: p.id, pluginName: p.pluginName, html: p.html, className: p.className }))
    const json = JSON.stringify({ menus, panels })
    if (json === lastMenus) return
    lastMenus = json
    send({ op: 'menus', session: phoneSession, menus, panels })
}

function startMenuSync() {
    menuTimer ??= setInterval(syncMenus, 300)
}

// ---- plugin windows ----

type FrameState = { iframe: HTMLIFrameElement; shown: boolean }
const frames = new Map<string, FrameState>()

function postToFrame(frame: FrameState, msg: Record<string, unknown>) {
    try {
        frame.iframe.contentWindow?.postMessage({ ...msg, type: 'PUI_FRAME_IN' }, '*')
    } catch {}
}

// ---- files the phone picked for a plugin, arriving in pieces ----

type PickedFile = { name: string; type: string; lastModified: number; size: number; parts: Uint8Array[] }
const pickedFiles = new Map<string, PickedFile[]>()

function fromBase64(data: string) {
    const bin = atob(data)
    const bytes = new Uint8Array(bin.length)
    for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
    return bytes
}

function receivePickedFiles(msg: any) {
    const frame = frames.get(msg.frame)
    const key = `${msg.frame}:${msg.reqId}`
    if (msg.op === 'file-pick') {
        // Picking was cancelled.
        pickedFiles.delete(key)
        if (frame) postToFrame(frame, { kind: 'files', reqId: msg.reqId, files: null })
        return
    }
    if (msg.op === 'file-pick-start') {
        const list = Array.isArray(msg.files) ? msg.files : []
        pickedFiles.set(key, list.map((f: any) => ({
            name: String(f?.name ?? 'file'),
            type: String(f?.type ?? ''),
            lastModified: Number(f?.lastModified) || Date.now(),
            size: Number(f?.size) || 0,
            parts: [],
        })))
        return
    }
    const files = pickedFiles.get(key)
    if (!files) return
    if (msg.op === 'file-pick-chunk') {
        const file = files[Number(msg.file)]
        if (file && typeof msg.data === 'string') file.parts.push(fromBase64(msg.data))
        return
    }
    if (msg.op === 'file-pick-end') {
        pickedFiles.delete(key)
        if (!frame) return
        const out = files.map((f) => {
            const data = new Uint8Array(f.parts.reduce((n, p) => n + p.length, 0))
            let at = 0
            for (const p of f.parts) {
                data.set(p, at)
                at += p.length
            }
            return { name: f.name, type: f.type, lastModified: f.lastModified, data: data.buffer }
        })
        frame.iframe.contentWindow?.postMessage({ type: 'PUI_FRAME_IN', kind: 'files', reqId: msg.reqId, files: out, drop: msg.drop, paste: msg.paste }, '*', out.map((f) => f.data))
    }
}

// Every plugin frame, so that pickers and downloads from closed windows
// can be answered too.
export function registerPluginFrame(name: string, iframe: HTMLIFrameElement) {
    const frame = frames.get(name)
    if (frame) frame.iframe = iframe
    else frames.set(name, { iframe, shown: false })
}

function openOnPhone(name: string, frame: FrameState) {
    send({ op: 'frame-open', frame: name })
    postToFrame(frame, { kind: 'open' })
}

export function pluginFrameShown(name: string, iframe: HTMLIFrameElement) {
    let frame = frames.get(name)
    if (!frame) frames.set(name, (frame = { iframe, shown: false }))
    frame.iframe = iframe
    sizeToPhone(frame)
    if (frame.shown) return
    frame.shown = true
    if (phoneConnected) openOnPhone(name, frame)
}

export function pluginFrameHidden(name: string) {
    const frame = frames.get(name)
    if (!frame?.shown) return
    frame.shown = false
    for (const key of pickedFiles.keys()) {
        if (key.startsWith(name + ':') && key.lastIndexOf(':') === name.length) pickedFiles.delete(key)
    }
    postToFrame(frame, { kind: 'close' })
    if (phoneConnected) send({ op: 'frame-close', frame: name })
}

export function pluginFrameRemoved(name: string) {
    pluginFrameHidden(name)
    if (phoneConnected && frames.has(name)) send({ op: 'frame-gone', frame: name })
    frames.delete(name)
}

// Images in plugin windows (data: URLs, and blob: data the frame inlines)
// travel to the phone once per connection; later uses send a reference the
// phone swaps for its own blob: URL. Lists that drop and re-add their rows
// while scrolling would otherwise send and decode every image again.
const ASSET_MIN_CHARS = 4096
const ASSET_SESSION_MAX_CHARS = 192 * 1024 * 1024
const ASSET_RE = /data:[\w.+-]+\/[\w.+-]+;base64,[A-Za-z0-9+/=]+/g
const sentAssets = new Set<string>()
let sentAssetChars = 0

function resetSentAssets() {
    sentAssets.clear()
    sentAssetChars = 0
}

// cyrb53 plus the length: enough to tell images apart, cheap on long strings.
function assetId(data: string): string {
    let h1 = 0xdeadbeef ^ data.length
    let h2 = 0x41c6ce57 ^ data.length
    for (let i = 0; i < data.length; i++) {
        const c = data.charCodeAt(i)
        h1 = Math.imul(h1 ^ c, 2654435761)
        h2 = Math.imul(h2 ^ c, 1597334677)
    }
    h1 = Math.imul(h1 ^ (h1 >>> 16), 2246822507) ^ Math.imul(h2 ^ (h2 >>> 13), 3266489909)
    h2 = Math.imul(h2 ^ (h2 >>> 16), 2246822507) ^ Math.imul(h1 ^ (h1 >>> 13), 3266489909)
    return (4294967296 * (2097151 & h2) + (h1 >>> 0)).toString(36) + '-' + data.length.toString(36)
}

function shareFrameAssets(json: string): string {
    // DOM batches only: downloads and pickers need the data itself.
    if (!json.startsWith('{"kind":"batch"') || !json.includes(';base64,')) return json
    return json.replace(ASSET_RE, (data) => {
        if (data.length < ASSET_MIN_CHARS) return data
        const id = assetId(data)
        if (!sentAssets.has(id)) {
            // Past the cap, images go inline as before.
            if (sentAssetChars + data.length > ASSET_SESSION_MAX_CHARS) return data
            sentAssets.add(id)
            sentAssetChars += data.length
            send({ op: 'frame-asset', id, data })
        }
        return `pui-asset:${id}`
    })
}

// What the frame's mirror sends: DOM changes, form values, downloads.
export function handlePluginFrameMessage(name: string, data: any) {
    const frame = frames.get(name)
    if (!phoneConnected || typeof data?.json !== 'string') return
    if (!frame?.shown && data.always !== true) return
    send({ op: 'frame', frame: name, json: shareFrameAssets(data.json) })
}

// ---- alerts from plugins: shown on the phone while it is connected ----

// ---- things only the device can do: its folders, a new browser tab ----
let pageSeq = 0
const pagePending = new Map<number, { resolve: (v: any) => void; reject: (err: Error) => void }>()

export function callPage(name: string, args?: unknown): Promise<any> {
    if (!phoneConnected || !sender) return Promise.reject(new Error('The page is not connected'))
    const reqId = ++pageSeq
    return new Promise((resolve, reject) => {
        pagePending.set(reqId, { resolve, reject })
        send({ op: 'page-call', reqId, name, args })
    })
}

const pendingAlerts = new Map<number, (answer: string | null) => void>()
let alertSeq = 0

// null: no phone to show it on.
export function relayPluginAlert(kind: 'normal' | 'error' | 'confirm', msg: string): Promise<string | null> | null {
    if (!phoneConnected || !sender) return null
    const reqId = ++alertSeq
    if (kind !== 'confirm') {
        send({ op: 'alert', reqId, kind, msg })
        return Promise.resolve('')
    }
    return new Promise((resolve) => {
        pendingAlerts.set(reqId, resolve)
        send({ op: 'alert', reqId, kind, msg })
    })
}

// ---- the phone's device: plugin frames answer size, touch and model
// questions as the phone would. Kept on the server, because plugins read
// some of it once when they load, before any phone has connected. ----

const DEVICE_KEY = 'plugin-ui/device.json'
let phoneDevice: PhoneDevice | null = null
let deviceLoaded: Promise<PhoneDevice | null> | null = null

export function getPhoneDevice(): Promise<PhoneDevice | null> {
    deviceLoaded ??= readPersistentJson<PhoneDevice>(DEVICE_KEY)
        .then((d) => (phoneDevice ??= d ?? null))
        .catch(() => phoneDevice)
    return deviceLoaded
}

function validDevice(d: any): PhoneDevice | null {
    if (!d || typeof d !== 'object') return null
    const num = (v: unknown, def: number) => (typeof v === 'number' && Number.isFinite(v) && v > 0 ? v : def)
    const media: Record<string, boolean> = {}
    if (d.media && typeof d.media === 'object') {
        for (const [k, v] of Object.entries(d.media)) if (typeof v === 'boolean') media[k] = v
    }
    return {
        ua: String(d.ua ?? ''),
        platform: String(d.platform ?? ''),
        maxTouchPoints: Math.max(0, Number(d.maxTouchPoints) || 0),
        dpr: num(d.dpr, 1),
        width: Math.round(num(d.width, 390)),
        height: Math.round(num(d.height, 844)),
        media,
    }
}

function sizeToPhone(frame: FrameState) {
    if (!phoneDevice) return
    frame.iframe.style.width = `${phoneDevice.width}px`
    frame.iframe.style.height = `${phoneDevice.height}px`
}

function setPhoneDevice(raw: unknown) {
    const device = validDevice(raw)
    if (!device) return
    const json = JSON.stringify(device)
    const changed = json !== JSON.stringify(phoneDevice)
    phoneDevice = device
    deviceLoaded = Promise.resolve(device)
    if (!changed) return
    for (const frame of frames.values()) {
        postToFrame(frame, { kind: 'device', device })
        if (frame.shown) sizeToPhone(frame)
    }
    void writePersistentJson(DEVICE_KEY, device).catch(() => {})
}
