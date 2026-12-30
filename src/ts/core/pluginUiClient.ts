// Phone side of the plugin UI relay (experiment).
//
// V3 plugins do not run on the phone. The phone mirrors its document to the
// core, forwards the user's clicks with the screen state of that moment, and
// applies whatever the plugins changed. Message display hooks of the plugins
// are run by the core.

import { get, writable } from 'svelte/store'
import { v4 } from 'uuid'
import { DomMirror, type DomBatch } from 'src/ts/plugins/apiV3/domSync'
import { applyProviderSnapshot } from 'src/ts/plugins/pluginProviders.svelte'
import { isNodeServer } from 'src/ts/platform'
import { isCoreRuntime } from './coreFlag'
import { fixBatchUnits, watchFrameHeight } from './frameViewport'
import { packBatch } from './sharedNodes'
import { ReceivedTexts, SentTexts } from './sharedTexts'
import type { DisplayTarget } from './chatDisplay.svelte'
import { language } from 'src/lang'
import { downloadFile, forageStorage } from 'src/ts/globalApi.svelte'
import { additionalChatMenu, additionalFloatingActionButtons, additionalHamburgerMenu, additionalSettingsMenu, alertStore, chatDeselected, chatPanelStore, DBState, selectedCharID, type ChatPanelDef, type MenuDef } from 'src/ts/stores.svelte'
import { alertConfirm, alertError, alertNormal } from 'src/ts/alert'

const EVENT_TYPES = ['pointerdown', 'pointerup', 'pointercancel', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu'] as const
const RECONNECT_MS = 2000
const DISPLAY_TIMEOUT_MS = 8000
const CONNECT_WAIT_MS = 3000
// A request sent just before the page froze or the network changed may never
// be answered, so neither step of connecting waits longer than this.
const CONNECT_STEP_MS = 10_000
// The server sends something at least every 20 seconds.
const SILENT_AFTER_MS = 45_000
const SILENT_ON_RETURN_MS = 25_000
const PROBE_WAIT_MS = 3000

let enabledPromise: Promise<boolean | null> | null = null
let ws: WebSocket | null = null
let mirror: DomMirror | null = null
let started = false
let reconnectTimer: ReturnType<typeof setTimeout> | null = null
let lastCtx = ''
let session = ''
let rootKeyEvents = new Set<string>()
let pressedPluginElement: Element | null = null
let reqSeq = 0
const pendingDisplay = new Map<number, { resolve: (v: string | null) => void; timer: ReturnType<typeof setTimeout>; input: string; target?: DisplayTarget }>()
const sentTexts = new SentTexts()
const receivedTexts = new ReceivedTexts()
let displayMissed = false
let openWaiters: ((open: boolean) => void)[] = []
// Set once waiting for this connection was in vain, so that the next message,
// or the next step of the same one, does not wait again.
let waitFailed = false
let lastHeardAt = 0
let probe: Promise<void> | null = null
let endProbe: (() => void) | null = null
// Goes up when messages drawn without the plugins can be drawn with them.
export const displayRecovered = writable(0)
// Another tab or device has the connection until this one is looked at again.
let replaced = false

function recoverMissedDisplay() {
    if (!displayMissed) return
    displayMissed = false
    displayRecovered.update((v) => v + 1)
}

async function authHeaders(): Promise<Record<string, string>> {
    const headers: Record<string, string> = {}
    try {
        const token = await forageStorage.createAuth()
        if (token) headers['risu-auth'] = token
    } catch {}
    return headers
}

export function isServerPluginUiEnabled(): Promise<boolean | null> {
    enabledPromise ??= (async () => {
        try {
            const res = await fetch('/api/plugin-ui/config', { headers: await authHeaders() })
            if (!res.ok) throw new Error(`config ${res.status}`)
            const enabled = (await res.json())?.enabled
            if (typeof enabled !== 'boolean') throw new Error('Invalid plugin UI configuration')
            return enabled
        } catch (err) {
            enabledPromise = null
            if (!isNodeServer) return false
            console.error('[pluginUi] could not determine plugin execution mode', err)
            if (!isCoreRuntime()) alertError(language.pluginUiConfigFailed)
            return null
        }
    })()
    return enabledPromise
}

function isOpen() {
    return !!ws && ws.readyState === WebSocket.OPEN
}


function send(msg: Record<string, unknown>) {
    if (!isOpen()) return false
    try {
        ws!.send(JSON.stringify({ type: 'pui', ...msg }))
        return true
    } catch {
        return false
    }
}

function nearestId(node: Node | null): string | undefined {
    for (let n = node; n && mirror; n = n.parentNode) {
        const id = mirror.getId(n)
        if (id) return id
    }
    return undefined
}

function idsOf(selector: string): string[] {
    const out: string[] = []
    try {
        document.querySelectorAll(selector).forEach((el) => {
            const id = mirror?.getId(el)
            if (id) out.push(id)
        })
    } catch {}
    return out
}

// Positions of what is under the finger and around the target. The core
// answers plugins' position questions from these; sent positions are
// refreshed after scrolling, which moves them.
const rectIds = new Set<string>()
const MAX_RECT_IDS = 300
function rectsAt(target: Node | null, x: number, y: number) {
    const rects: Record<string, number[]> = {}
    const addRect = (el: Element) => {
        const id = mirror!.getId(el)
        if (!id || rects[id]) return
        const r = el.getBoundingClientRect()
        rects[id] = [r.x, r.y, r.width, r.height]
        if (rectIds.size < MAX_RECT_IDS) rectIds.add(id)
    }
    try {
        for (const el of document.elementsFromPoint(x, y)) addRect(el)
    } catch {}
    for (let n = target; n; n = n.parentNode) {
        if (n.nodeType === Node.ELEMENT_NODE) addRect(n as Element)
    }
    return rects
}

function refreshedRects() {
    const rects: Record<string, number[]> = {}
    for (const id of rectIds) {
        const el = mirror?.nodeOf.get(id) as Element | undefined
        if (!el || el.nodeType !== Node.ELEMENT_NODE || !el.isConnected) {
            rectIds.delete(id)
            continue
        }
        const r = el.getBoundingClientRect()
        rects[id] = [r.x, r.y, r.width, r.height]
    }
    return rects
}

function answerRects(msg: any) {
    const rects: Record<string, number[] | null> = {}
    for (const id of Array.isArray(msg.ids) ? msg.ids : []) {
        const el = mirror?.nodeOf.get(String(id)) as Element | undefined
        if (!el || el.nodeType !== Node.ELEMENT_NODE || !el.isConnected) {
            rects[id] = null
            continue
        }

        const r = el.getBoundingClientRect()
        rects[id] = [r.x, r.y, r.width, r.height]
    }
    send({ op: 'rects-result', reqId: msg.reqId, rects })
}

function applyElementCommand(id: string, command: string, options?: boolean | ScrollIntoViewOptions) {
    const el = mirror?.nodeOf.get(id)
    if (!(el instanceof Element) || !el.isConnected || el.ownerDocument !== document) return
    try {
        if (command === 'focus' && (el instanceof HTMLElement || el instanceof SVGElement)) el.focus()
        else if (command === 'scrollIntoView') el.scrollIntoView(options)
    } catch (err) {
        console.warn('[pluginUi] element command failed', err)
    }
}

// Only elements created in the core have an 's' ID. Never forward typing
// from the Risu editor or from a text field inside a plugin overlay.
function pluginElement(target: EventTarget | null): Element | null {
    if (!(target instanceof Element) || target.closest('input, textarea, select, [contenteditable], [role="textbox"]')) return null
    return mirror?.getId(target)?.startsWith('s') ? target : null
}

function onRootKey(e: KeyboardEvent) {
    if (!isOpen() || !rootKeyEvents.has(e.type) || e.isComposing || document.hidden) return
    // A press on a non-focusable game surface leaves focus on the body.
    const el = pluginElement(e.target === document.body ? pressedPluginElement : e.target)
    if (!el?.isConnected || el.closest('[hidden], [inert], [aria-hidden="true"]')) return
    send({
        op: 'ev', session, evType: e.type, target: nearestId(el), focus: idsOf(':focus'),
        key: e.key, code: e.code, repeat: e.repeat,
        altKey: e.altKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, metaKey: e.metaKey,
    })
}

function clearKeyTarget() {
    pressedPluginElement = null
}

// Moves are sent only while pressed (drags), at most once a frame.
const MOVE_TYPES = ['pointermove', 'mousemove'] as const
let pressedPointers = 0
const pendingMoves = new Map<string, () => void>()
let moveFrame: number | null = null

function queueMove(key: string, sendIt: () => void) {
    pendingMoves.set(key, sendIt)
    moveFrame ??= requestAnimationFrame(() => {
        moveFrame = null
        const moves = [...pendingMoves.values()]
        pendingMoves.clear()
        for (const m of moves) m()
    })
}

function flushQueuedMove(key: string) {
    const fn = pendingMoves.get(key)
    if (!fn) return
    pendingMoves.delete(key)
    fn()
}

function dropQueuedMoves(prefix: string) {
    for (const key of [...pendingMoves.keys()]) {
        if (key.startsWith(prefix)) pendingMoves.delete(key)
    }
}

function onRootMove(e: Event) {
    if (!isOpen() || !mirror || pressedPointers <= 0) return
    const me = e as PointerEvent
    queueMove('root:' + e.type, () => send({
        op: 'ev',
        evType: e.type,
        target: nearestId(e.target as Node),
        x: me.clientX ?? 0,
        y: me.clientY ?? 0,
        rects: rectsAt(e.target as Node, me.clientX ?? 0, me.clientY ?? 0),
        button: -1,
        buttons: me.buttons ?? 0,
        pointerId: me.pointerId,
        pointerType: me.pointerType,
        move: true,
    }))
}

// Plugins listen for scrolling to move what they placed, then read positions.
const rootScrollTimers = new Map<string, ReturnType<typeof setTimeout>>()
function onRootScroll(e: Event) {
    if (!isOpen() || !mirror) return
    const id = e.target === document ? 'doc' : nearestId(e.target as Node)
    if (!id || rootScrollTimers.has(id)) return
    rootScrollTimers.set(id, setTimeout(() => {
        rootScrollTimers.delete(id)
        send({ op: 'ev', evType: 'scroll', target: id === 'doc' ? undefined : id, rects: refreshedRects() })
    }, 50))
}

function onEvent(e: Event) {
    if (!isOpen() || !mirror) return
    if (e.type === 'pointerdown' || e.type === 'mousedown') pressedPluginElement = pluginElement(e.target)
    const me = e as PointerEvent
    if (e.type === 'pointerdown') pressedPointers++
    else if (e.type === 'pointerup' || e.type === 'pointercancel') pressedPointers = Math.max(0, pressedPointers - 1)
    // The target must exist in the core before the event reaches it.
    mirror.flush()
    const x = me.clientX ?? 0
    const y = me.clientY ?? 0
    const rects = rectsAt(e.target as Node, x, y)
    send({
        op: 'ev',
        evType: e.type,
        target: nearestId(e.target as Node),
        x,
        y,
        button: me.button ?? 0,
        buttons: me.buttons ?? 0,
        altKey: !!me.altKey,
        ctrlKey: !!me.ctrlKey,
        shiftKey: !!me.shiftKey,
        metaKey: !!me.metaKey,
        pointerType: (me as PointerEvent).pointerType,
        pointerId: me.pointerId,
        active: idsOf(':active'),
        hover: idsOf(':hover'),
        focus: idsOf(':focus'),
        rects,
    })
}

function currentCtx(): { chaId: string; chatId: string } | null {
    try {
        if (get(chatDeselected)) return null
        const char = DBState.db.characters[get(selectedCharID)]
        const chat = char?.chats?.[char.chatPage]
        if (!char?.chaId || !chat?.id) return null
        return { chaId: char.chaId, chatId: chat.id }
    } catch {
        return null
    }
}

function sendCtx(force = false) {
    const ctx = currentCtx()
    if (!ctx) {
        if ((lastCtx || force) && send({ op: 'ctx', clear: true })) lastCtx = ''
        return
    }
    const key = `${ctx.chaId}/${ctx.chatId}`
    if (!force && key === lastCtx) return
    if (send({ op: 'ctx', ...ctx })) lastCtx = key
}

function sendScreen() {
    if (!mirror) return
    clearFileRequests()
    for (const name of [...frames.keys()]) closeFrame(name)
    clearKeyTarget()
    rootKeyEvents.clear()
    mirror.resetForNewRemote()
    session = Math.random().toString(36).slice(2)
    sentTexts.clear()
    receivedTexts.clear()
    lastCtx = ''
    sendCtx(true)
    sendDevice(true)
    send({ op: 'batch', session, batch: packBatch(mirror.snapshot(), sentTexts) })
}

function handleMessage(raw: string) {
    let msg: any
    try {
        msg = JSON.parse(raw)
    } catch {
        return
    }
    if (!msg || msg.type !== 'pui') return
    if (msg.session !== undefined && msg.session !== session) return
    if (msg.op === 'resync') {
        sendScreen()
        recoverMissedDisplay()
        return
    }
    if (msg.op === 'menu-chat-failed') {
        alertError(language.errors.chatLoadFailed)
        return
    }
    if (msg.op === 'menu-chat-busy') {
        alertError(language.pluginChatBusy)
        return
    }
    if (msg.op === 'element') {
        applyElementCommand(msg.id, msg.command, msg.options)
        return
    }
    if (msg.op === 'root-keys' && Array.isArray(msg.types)) {
        rootKeyEvents = new Set(msg.types)
        return
    }
    if (msg.op === 'providers' && Array.isArray(msg.models)) {
        applyProviderSnapshot(msg.models)
        return
    }
    if (msg.op === 'batch' && msg.batch && mirror) {
        mirror.applyRemote(msg.batch as DomBatch)
        return
    }
    if (msg.op === 'rects') {
        answerRects(msg)
        return
    }
    if (msg.op === 'menus') {
        applyMenus(msg.menus, msg.panels)
        return
    }
    if (msg.op === 'frame-open' && typeof msg.frame === 'string') {
        openFrame(msg.frame)
        return
    }
    if (msg.op === 'frame-close' && typeof msg.frame === 'string') {
        closeFrame(msg.frame)
        return
    }
    if (msg.op === 'frame-gone' && typeof msg.frame === 'string') {
        stopFrameSounds(msg.frame)
        return
    }
    if (msg.op === 'frame-asset' && typeof msg.id === 'string' && typeof msg.data === 'string') {
        storeFrameAsset(msg.id, msg.data)
        return
    }
    if (msg.op === 'frame' && typeof msg.frame === 'string' && typeof msg.json === 'string') {
        const frame = frames.get(msg.frame)
        const json = resolveFrameAssets(msg.json)
        if (json === null) {
            // An image this page no longer holds: start over with a fresh snapshot.
            sendScreen()
            return
        }
        let data: any
        try {
            data = JSON.parse(json)
        } catch {
            return
        }
        if (data?.kind === 'download') {
            void saveDownload(String(data.name ?? 'download'), String(data.url ?? ''))
            return
        }
        if (receiveFramePiece(msg.frame, data)) return
        if (data?.kind === 'pick-file') {
            showFilePicker(msg.frame, data)
            return
        }
        if (!frame) return
        if (frame.mirror) applyFrameData(frame, data)
        else frame.pending.push(data)
        return
    }
    if (msg.op === 'alert') {
        showAlert(msg)
        return
    }
    if (msg.op === 'page-call') {
        void import('./pageCalls')
            .then((m) => m.runPageCall(msg.name, msg.args))
            .then((data) => {
                const answer = { op: 'page-answer', reqId: msg.reqId, data: data ?? null }
                if (JSON.stringify(answer).length > MAX_ANSWER_CHARS) throw new Error('The result is too large')
                send(answer)
            })
            .catch((err) => send({ op: 'page-answer', reqId: msg.reqId, error: String((err as Error)?.message ?? err) }))
        return
    }
    if (msg.op === 'call-answer') {
        receiveCallAnswer(msg)
        return
    }
    if (msg.op === 'display-ready') {
        displayRecovered.update((v) => v + 1)
        return
    }
    if (msg.op === 'display-result') {
        // Read even when nobody waits any more: later answers may refer to it.
        const result = receivedTexts.unpack(msg.data)
        const p = pendingDisplay.get(msg.reqId)
        if (!p) return
        // The core does not have a text this side counted on: send it in full.
        if (msg.missing === true && send({ op: p.target ? 'display-cache' : 'display', reqId: msg.reqId, data: p.input, session, target: p.target })) return
        pendingDisplay.delete(msg.reqId)
        clearTimeout(p.timer)
        p.resolve(msg.unchanged === true ? p.input : msg.missing === true ? missed(p.input, p.target) : result ?? null)
    }
}

function scheduleReconnect() {
    if (reconnectTimer !== null) return
    reconnectTimer = setTimeout(() => {
        reconnectTimer = null
        void connect()
    }, RECONNECT_MS)
}

let connecting = false

async function connect() {
    if (isOpen() || connecting) return
    connecting = true
    replaced = false
    try {
        await openSocket()
    } finally {
        connecting = false
    }
}

async function requestTicket(): Promise<string> {
    const abort = new AbortController()
    let timer: ReturnType<typeof setTimeout> | undefined
    const ask = async () => {
        const res = await fetch('/api/plugin-ui/ticket', { method: 'POST', headers: await authHeaders(), signal: abort.signal })
        if (!res.ok) throw new Error(`ticket ${res.status}`)
        return (await res.json())?.ticket ?? ''
    }
    try {
        return await Promise.race([ask(), new Promise<never>((_, reject) => {
            timer = setTimeout(() => {
                reject(new Error('ticket timed out'))
                abort.abort()
            }, CONNECT_STEP_MS)
        })])
    } finally {
        clearTimeout(timer)
    }
}

async function openSocket() {
    if (ws && ws.readyState === WebSocket.CONNECTING) return
    let ticket = ''
    try {
        ticket = await requestTicket()
    } catch (err) {
        console.warn('[pluginUi] ticket failed', err)
        scheduleReconnect()
        return
    }
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
    const socket = new WebSocket(`${proto}//${location.host}/api/plugin-ui/ws?ticket=${encodeURIComponent(ticket)}`)
    ws = socket
    const openTimer = setTimeout(() => {
        if (ws !== socket) return
        dropSocket(socket)
        scheduleReconnect()
    }, CONNECT_STEP_MS)
    socket.addEventListener('open', () => {
        clearTimeout(openTimer)
        if (ws !== socket || !mirror) return
        lastHeardAt = Date.now()
        waitFailed = false
        // A new core session reopens the windows it still has open.
        sendScreen()
        // The core starts this connection knowing no images; the reopened
        // windows bring theirs again. (Same socket resyncs keep them.)
        clearFrameAssets()
        recoverMissedDisplay()
        resumeCalls()
        settleWaiters(true)
    })
    socket.addEventListener('message', (ev) => {
        if (ws !== socket) return
        lastHeardAt = Date.now()
        endProbe?.()
        if (typeof ev.data === 'string') handleMessage(ev.data)
    })
    socket.addEventListener('close', (ev) => {
        clearTimeout(openTimer)
        if (ws !== socket) return
        forgetSocket()
        // 4010: another tab or device took over. Reconnecting right away
        // would take it back and the two would keep swapping; this one
        // comes back when it is looked at again.
        if (ev.code === 4010) {
            replaced = true
            settleWaiters(false)
            return
        }
        scheduleReconnect()
    })
    socket.addEventListener('error', () => {})
}

function forgetSocket() {
    ws = null
    endProbe?.()
    clearKeyTarget()
    rootKeyEvents.clear()
    pendingMoves.clear()
    for (const frame of frames.values()) cancelFrameEdit(frame)
    clearFileRequests()
    applyProviderSnapshot([])
    applyMenus({}, [])
    if (pendingDisplay.size > 0) displayMissed = true
    for (const [id, p] of pendingDisplay) {
        clearTimeout(p.timer)
        p.resolve(missed(p.input, p.target))
        pendingDisplay.delete(id)
    }
}

// The browser can take minutes to report the end of a connection that died
// silently, so it is given up here without waiting for the close event.
function dropSocket(socket: WebSocket) {
    if (ws !== socket) return
    forgetSocket()
    try { socket.close() } catch {}
}

function checkConnection(silentFor: number) {
    if (!isOpen() || probe || Date.now() - lastHeardAt < silentFor) return
    const socket = ws!
    probe = new Promise((resolve) => {
        const timer = setTimeout(() => {
            // Before the drop, which would end the probe as answered.
            finish()
            if (ws !== socket) return
            waitFailed = true
            dropSocket(socket)
            void connect()
        }, PROBE_WAIT_MS)
        const finish = () => {
            clearTimeout(timer)
            probe = null
            endProbe = null
            resolve()
        }
        endProbe = finish
    })
    send({ op: 'ping' })
}

function settleWaiters(open: boolean) {
    const waiters = openWaiters
    openWaiters = []
    for (const w of waiters) w(open)
}

function waitOpen(): Promise<boolean> {
    if (isOpen()) return Promise.resolve(true)
    if (replaced || waitFailed) return Promise.resolve(false)
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            openWaiters = openWaiters.filter((w) => w !== done)
            waitFailed = true
            resolve(false)
        }, CONNECT_WAIT_MS)
        const done = (open: boolean) => {
            clearTimeout(timer)
            resolve(open)
        }
        openWaiters.push(done)
    })
}

// ---- work done by the core for this page (see coreCalls.ts) ----

type PendingCall = {
    seen: number
    answer: (v: unknown) => void
    fail: (err: Error) => void
    finish: () => void
    onChunk?: (chunk: any) => void
}
const pendingCalls = new Map<string, PendingCall>()
// The server closes the connection above 32 MB; text can take 3 bytes a letter.
const MAX_ANSWER_CHARS = 10_000_000

export async function canCallCore(): Promise<boolean> {
    return started && await waitOpen()
}

export function callCore(name: string, args: unknown, options: { signal?: AbortSignal | null; onChunk?: (chunk: any) => void } = {}) {
    const id = v4()
    let answer!: (v: unknown) => void
    let finish!: () => void
    let failAnswer!: (err: Error) => void
    let failEnd!: (err: Error) => void
    const answered = new Promise<unknown>((resolve, reject) => { answer = resolve; failAnswer = reject })
    const finished = new Promise<void>((resolve, reject) => { finish = resolve; failEnd = reject })
    finished.catch(() => {})
    const fail = (err: Error) => {
        pendingCalls.delete(id)
        failAnswer(err)
        failEnd(err)
    }
    const abort = () => {
        if (!pendingCalls.has(id)) return
        send({ op: 'call-stop', id })
        fail(new Error('Aborted'))
    }
    pendingCalls.set(id, { seen: 0, answer, fail, finish, onChunk: options.onChunk })
    if (options.signal?.aborted) abort()
    else {
        options.signal?.addEventListener('abort', abort, { once: true })
        sendCtx()
        if (!send({ op: 'call', id, name, args })) fail(new Error(language.coreReplyInterrupted))
    }
    return { answer: answered, finished, abort }
}

function receiveCallAnswer(msg: any) {
    const call = pendingCalls.get(msg.id)
    if (!call) return
    if (msg.kind === 'lost') return call.fail(new Error(language.coreReplyInterrupted))
    if (msg.seq < call.seen) return // sent again after a reconnect
    call.seen = msg.seq + 1
    if (msg.kind === 'answer') call.answer(msg.data)
    else if (msg.kind === 'chunk') call.onChunk?.(msg.data)
    else if (msg.kind === 'error') call.fail(new Error(String(msg.error)))
    if (msg.last !== true) return
    pendingCalls.delete(msg.id)
    call.finish()
    send({ op: 'call-stop', id: msg.id })
}

function resumeCalls() {
    for (const [id, call] of pendingCalls) send({ op: 'call-resume', id, seen: call.seen })
}

// Registered in pluginV2.editdisplay: the core runs the V3 plugins' display
// handlers on this message and sends the result back.
export async function displayViaCore(data: string): Promise<string> {
    return (await requestDisplay(data)) ?? data
}

export function serverChatDisplayActive() {
    return started
}

export function chatDisplayLookup(chaId: string, index: number) {
    if (!started || index < 0) return undefined
    const char = DBState.db.characters[get(selectedCharID)]
    const chat = char?.chats?.[char.chatPage]
    const msg = chat?.message?.[index]
    if (char?.chaId !== chaId || !chat?.id || msg?.role !== 'char' || !msg.chatId) return undefined
    // A stream is a preview, not a second output. Markdown still renders.
    // Once the reply is complete this page draws it, as the server only draws
    // saved replies and plugins may work on this one for minutes before that.
    if (chat.isStreaming && index === chat.message.length - 1) {
        return chat.streamComplete ? undefined : { lookup: async (input: string) => input }
    }
    const target = { chaId, chatId: chat.id, messageId: msg.chatId, index, swipe: msg.swipeId ?? 0, text: msg.data }
    return { lookup: (input: string) => requestDisplay(input, target) }
}

// A lookup that got no answer found no finished picture: the page draws the
// message itself. Returning the text would pass it off as already drawn.
function missed(data: string, target?: DisplayTarget): string | null {
    return target ? null : data
}

async function requestDisplay(data: string, target?: DisplayTarget): Promise<string | null> {
    if (probe) await probe
    if (!(await waitOpen())) {
        displayMissed = true
        return missed(data, target)
    }
    const ctx = currentCtx()
    if (target && (ctx?.chaId !== target.chaId || ctx.chatId !== target.chatId)) return data
    const reqId = ++reqSeq
    return new Promise<string | null>((resolve) => {
        const timer = setTimeout(() => {
            pendingDisplay.delete(reqId)
            displayMissed = true
            checkConnection(DISPLAY_TIMEOUT_MS)
            resolve(missed(data, target))
        }, DISPLAY_TIMEOUT_MS)
        pendingDisplay.set(reqId, { resolve, timer, input: data, target })
        // The core must know which chat this is before plugins draw it.
        sendCtx()
        if (!send({
            op: target ? 'display-cache' : 'display', reqId, session, data: sentTexts.pack(data),
            target: target && { ...target, text: sentTexts.pack(target.text) },
        })) {
            clearTimeout(timer)
            pendingDisplay.delete(reqId)
            displayMissed = true
            resolve(missed(data, target))
        }
    })
}

export function startPluginUiClient() {
    if (started) return
    started = true
    mirror = new DomMirror({
        doc: document,
        prefix: `p${Math.random().toString(36).slice(2, 7)}_`,
        send: (batch) => {
            if (isOpen()) send({ op: 'batch', batch: packBatch(batch, sentTexts) })
        },
        skipElement: (el) => {
            const n = el.localName
            return n === 'script' || n === 'iframe' || n === 'noscript'
        },
        styleText: false,
        sanitize: true,
        flushDelayMs: 120,
    })
    mirror.start()
    for (const type of ['keydown', 'keyup', 'keypress'] as const) {
        window.addEventListener(type, onRootKey, { capture: true, passive: true })
    }
    document.addEventListener('focusin', () => {
        clearKeyTarget()
        if (isOpen()) send({ op: 'focus', session, focus: idsOf(':focus') })
    })
    window.addEventListener('blur', clearKeyTarget)
    document.addEventListener('visibilitychange', clearKeyTarget)
    for (const type of EVENT_TYPES) {
        window.addEventListener(type, onEvent, { capture: true, passive: true })
    }
    for (const type of MOVE_TYPES) {
        window.addEventListener(type, onRootMove, { capture: true, passive: true })
    }
    document.addEventListener('scroll', onRootScroll, { capture: true, passive: true })
    let resizeTimer: ReturnType<typeof setTimeout> | null = null
    window.addEventListener('resize', () => {
        if (resizeTimer !== null) clearTimeout(resizeTimer)
        resizeTimer = setTimeout(() => {
            resizeTimer = null
            sendDevice()
        }, 300)
    })
    setInterval(() => sendCtx(), 500)
    const resume = () => {
        if (document.visibilityState !== 'visible') return
        if (isOpen()) checkConnection(SILENT_ON_RETURN_MS)
        else void connect()
    }
    setInterval(() => checkConnection(SILENT_AFTER_MS), 5000)
    document.addEventListener('visibilitychange', resume)
    window.addEventListener('focus', resume)
    window.addEventListener('pointerdown', resume, { capture: true, passive: true })
    void connect()
}

// ---- plugin menus: shown here, run in the core ----

const menuStores = (): Record<string, MenuDef[]> => ({
    chat: additionalChatMenu,
    hamburger: additionalHamburgerMenu,
    action: additionalFloatingActionButtons,
    settings: additionalSettingsMenu,
})

const remoteEntries = new WeakSet<MenuDef | ChatPanelDef>()
function replaceRemote<T extends MenuDef | ChatPanelDef>(store: T[], incoming: T[]) {
    const local = store.filter(item => !remoteEntries.has(item))
    store.splice(0, store.length, ...local, ...incoming.filter(item => !local.some(entry => entry.id === item.id)))
    // Svelte wraps the entries when inserted, so track the stored references.
    for (let i = local.length; i < store.length; i++) remoteEntries.add(store[i])
}

function applyMenus(menus: any, panels: any) {
    const owner = session
    if (menus && typeof menus === 'object') {
        for (const [key, store] of Object.entries(menuStores())) {
            const list = Array.isArray(menus[key]) ? menus[key] : []
            const items: MenuDef[] = list.map((m: any) => ({
                id: String(m.id),
                name: String(m.name ?? ''),
                icon: String(m.icon ?? ''),
                iconType: m.iconType === 'html' || m.iconType === 'img' ? m.iconType : 'none',
                callback: () => {
                    if (owner !== session) return
                    sendCtx(true)
                    send({ op: 'menu', session, menu: key, id: String(m.id), token: m.token })
                },
            }))
            replaceRemote(store, items)
        }
    }
    if (Array.isArray(panels)) {
        const items: ChatPanelDef[] = panels.map((p: any) => ({
            id: String(p.id),
            pluginName: String(p.pluginName ?? ''),
            html: String(p.html ?? ''),
            className: typeof p.className === 'string' ? p.className : undefined,
        }))
        replaceRemote(chatPanelStore, items)
    }
}

// ---- plugin windows: a script-less frame mirrors the plugin's own frame ----

type PhoneFrame = {
    name: string
    el: HTMLIFrameElement
    mirror: DomMirror | null
    pending: any[]
    pressed: number
    edit?: FrameEdit
    composing?: Element
    clickedCheckable: WeakSet<Element>
    // Set while something inside the window itself is dragged, and the element files are held over.
    ownDrag?: boolean
    fileDragOver?: string
    // Scroll positions the core set here, and when the user last scrolled each element.
    fromCore: Map<Element, { top: number; left: number }>
    // Events the plugin listens for that are not sent otherwise.
    wants: Set<string>
    // Count of the user's edits, so an answer to an older one never undoes a newer.
    edits: number
    held: Map<Element, { value: string; edits: number }>
    lastSelection: string
    selectionTimer?: ReturnType<typeof setTimeout>
    watched: WeakSet<Element>
    wheelTaken: WeakSet<Element>
    // Pressing these leaves the focus where it is.
    keepsFocus: WeakSet<Element>
    // The plugin is moving the focus, not the user.
    focusing: boolean
    userScrolled: Map<Element, number>
    scrollTimers: Map<Element, ReturnType<typeof setTimeout>>
}
const frames = new Map<string, PhoneFrame>()
const FRAME_EVENTS = [...EVENT_TYPES, 'compositionstart', 'compositionend', 'focusin', 'focusout', 'input', 'change', 'keydown', 'keyup', 'submit', 'cancel'] as const
const FRAME_MOVES = ['pointermove', 'mousemove'] as const
const FRAME_OVERS = ['pointerover', 'pointerout', 'mouseover', 'mouseout'] as const
const FRAME_DRAGS = ['dragstart', 'dragend', 'dragenter', 'dragover', 'dragleave', 'drop'] as const
const FRAME_TOUCHES = ['touchstart', 'touchmove', 'touchend', 'touchcancel'] as const
let alertOpen = false
let alertWatched = false

function applyFrameLayer(el: HTMLIFrameElement) {
    // Below the app's alerts, as plugin windows are on a normal client.
    el.style.zIndex = alertOpen ? '40' : '1000'
}

function watchAlerts() {
    if (alertWatched) return
    alertWatched = true
    alertStore.subscribe((a) => {
        alertOpen = a.type !== 'none'
        for (const f of frames.values()) applyFrameLayer(f.el)
    })
}

function openFrame(name: string) {
    closeFrame(name)
    watchAlerts()
    const el = document.createElement('iframe')
    // No scripts: the frame only shows what the plugin drew.
    el.setAttribute('sandbox', 'allow-same-origin')
    el.setAttribute('allowTransparency', 'true')
    el.style.cssText = 'position:fixed;top:0;left:0;width:100%;height:100%;border:none;background:transparent;display:block'
    applyFrameLayer(el)
    const frame: PhoneFrame = { name, el, mirror: null, pending: [], pressed: 0, clickedCheckable: new WeakSet(), fromCore: new Map(), wants: new Set(), edits: 0, held: new Map(), lastSelection: 'null', watched: new WeakSet(), wheelTaken: new WeakSet(), keepsFocus: new WeakSet(), focusing: false, userScrolled: new Map(), scrollTimers: new Map() }
    frames.set(name, frame)
    el.addEventListener('load', () => {
        const doc = el.contentDocument
        if (!doc || frames.get(name) !== frame) return
        frame.mirror = new DomMirror({
            doc,
            prefix: 'q',
            // Only editable elements the user types into are watched (see watchEditable).
            send: (batch) => {
                if (frames.get(name) === frame) send({ op: 'frame-dom', frame: name, batch })
            },
            styleText: true,
            sanitize: true,
            flushDelayMs: 1000,
            // Events that stay inside a shadow tree never reach the document.
            onShadowRoot: (root) => {
                for (const type of FRAME_EVENTS) {
                    root.addEventListener(type, (e) => { if (!e.composed) onFrameEvent(frame, e) }, { capture: true })
                }
                root.addEventListener('scroll', (e) => onFrameScroll(frame, e), { capture: true, passive: true })
            },
        })
        for (const type of FRAME_EVENTS) {
            doc.addEventListener(type, (e) => onFrameEvent(frame, e), { capture: true })
        }
        for (const type of FRAME_MOVES) {
            doc.addEventListener(type, (e) => onFrameMove(frame, e), { capture: true, passive: true })
        }
        for (const type of FRAME_OVERS) {
            doc.addEventListener(type, (e) => onFrameOver(frame, e as PointerEvent), { capture: true, passive: true })
        }
        doc.addEventListener('wheel', (e) => onFrameWheel(frame, e), { capture: true, passive: false })
        doc.addEventListener('paste', (e) => onFramePaste(frame, e), { capture: true })
        doc.addEventListener('selectionchange', () => onFrameSelection(frame))
        for (const type of FRAME_DRAGS) {
            doc.addEventListener(type, (e) => onFrameDrag(frame, e as DragEvent), { capture: true })
        }
        for (const type of FRAME_TOUCHES) {
            doc.addEventListener(type, (e) => onFrameTouch(frame, e as TouchEvent), { capture: true, passive: true })
        }
        doc.addEventListener('scroll', (e) => onFrameScroll(frame, e), { capture: true, passive: true })
        watchFrameHeight(doc)
        const pending = frame.pending
        frame.pending = []
        for (const data of pending) applyFrameData(frame, data)
    }, { once: true })
    el.srcdoc = '<!DOCTYPE html><html><head></head><body></body></html>'
    document.body.appendChild(el)
}

// Images of plugin windows, sent once per connection (see shareFrameAssets
// in pluginUiCore): id -> a blob: URL here, so a row that is dropped and
// drawn again reuses the same image instead of receiving and decoding it anew.
const frameAssets = new Map<string, string>()
const FRAME_ASSET_RE = /pui-asset:([a-z0-9]+-[a-z0-9]+)/g

function dataUrlBlob(data: string): Blob | null {
    const m = /^data:([^;,]+);base64,([A-Za-z0-9+/=]*)$/.exec(data)
    if (!m) return null
    try {
        const bin = atob(m[2])
        const bytes = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
        return new Blob([bytes], { type: m[1] })
    } catch {
        return null
    }
}

function storeFrameAsset(id: string, data: string) {
    if (frameAssets.has(id)) return
    const blob = dataUrlBlob(data)
    if (blob) frameAssets.set(id, URL.createObjectURL(blob))
}

function resolveFrameAssets(json: string): string | null {
    if (!json.includes('pui-asset:')) return json
    let missing = false
    const out = json.replace(FRAME_ASSET_RE, (whole, id: string) => {
        const url = frameAssets.get(id)
        if (!url) missing = true
        return url ?? whole
    })
    return missing ? null : out
}

function clearFrameAssets() {
    for (const url of frameAssets.values()) URL.revokeObjectURL(url)
    frameAssets.clear()
}

function closeFrame(name: string) {
    const frame = frames.get(name)
    if (!frame) return
    cancelFrameEdit(frame)
    clearFileRequests(name)
    for (const timer of frame.scrollTimers.values()) clearTimeout(timer)
    frame.scrollTimers.clear()
    clearTimeout(frame.selectionTimer)
    dropQueuedMoves(`${name}:`)
    for (const [el, pic] of canvasPictures) if (pic.frame === name) dropCanvasPicture(el)
    frames.delete(name)
    frame.el.remove()
}

function isModal(dialog: HTMLDialogElement) {
    try { return dialog.matches(':modal') } catch { return false }
}

// Phone frames run without scripts, and a canvas in such a page shows its
// fallback content, never a bitmap. So each picture becomes the canvas's
// background image. Newest picture per canvas wins; decoding can finish out
// of order.
const canvasSeq = new WeakMap<Element, number>()
let canvasCounter = 0
const canvasPictures = new Map<HTMLElement, { frame: string; url: string }>()

function paintCanvas(el: HTMLElement, url: string) {
    const s = el.style
    s.setProperty('background-image', `url("${url}")`, 'important')
    s.setProperty('background-size', '100% 100%', 'important')
    s.setProperty('background-repeat', 'no-repeat', 'important')
    s.setProperty('background-origin', 'content-box', 'important')
    s.setProperty('background-position', '0 0', 'important')
}

function dropCanvasPicture(el: HTMLElement) {
    const pic = canvasPictures.get(el)
    if (!pic) return
    canvasPictures.delete(el)
    URL.revokeObjectURL(pic.url)
}

// The mirror rewrites style attributes, which removes the picture.
function repaintCanvases(frame: string) {
    for (const [el, pic] of canvasPictures) {
        if (pic.frame !== frame) continue
        if (el.isConnected) paintCanvas(el, pic.url)
        else dropCanvasPicture(el)
    }
}

async function drawFrameCanvas(frame: PhoneFrame, id: string, data: string) {
    const el = frame.mirror?.nodeOf.get(id) as HTMLCanvasElement | undefined
    if (!el || el.localName !== 'canvas' || !data.startsWith('data:image/')) return
    const seq = ++canvasCounter
    canvasSeq.set(el, seq)
    const blob = dataUrlBlob(data)
    if (!blob) return
    const url = URL.createObjectURL(blob)
    try {
        // Decode first so the old picture stays until the new one is ready.
        const img = new Image()
        img.src = url
        await img.decode()
    } catch {
        URL.revokeObjectURL(url)
        return
    }
    if (canvasSeq.get(el) !== seq || !el.isConnected || frames.get(frame.name) !== frame) {
        URL.revokeObjectURL(url)
        return
    }
    const old = canvasPictures.get(el)?.url
    canvasPictures.set(el, { frame: frame.name, url })
    paintCanvas(el, url)
    if (old) setTimeout(() => URL.revokeObjectURL(old), 1000)
}

// Content that gets shorter moves the scroll position by itself. That is the
// core's change, not the user's, so its scroll event must not count as theirs.
function keepScrollOwner(frame: PhoneFrame, apply: () => void) {
    const before = new Map<Element, { top: number; left: number }>()
    for (const el of [...frame.fromCore.keys(), ...frame.userScrolled.keys()]) {
        before.set(el, { top: el.scrollTop, left: el.scrollLeft })
    }
    apply()
    for (const [el, was] of before) {
        if (!el.isConnected) {
            frame.fromCore.delete(el)
            frame.userScrolled.delete(el)
            continue
        }
        const top = el.scrollTop
        const left = el.scrollLeft
        if (top !== was.top || left !== was.left) frame.fromCore.set(el, { top, left })
    }
}

function applyFrameData(frame: PhoneFrame, data: any) {
    const m = frame.mirror!
    if (data?.kind === 'canvas' && typeof data.id === 'string' && typeof data.data === 'string') {
        void drawFrameCanvas(frame, data.id, data.data)
        return
    }
    if (data?.kind === 'batch' && data.batch) {
        const modalIds = Array.isArray(data.modals) ? new Set<string>(data.modals) : null
        // Close through the native API before the mirror removes "open".
        // Removing just the attribute can leave the document inert.
        if (modalIds) {
            for (const dialog of frame.el.contentDocument?.querySelectorAll<HTMLDialogElement>('dialog[open]') ?? []) {
                if (!modalIds.has(m.getId(dialog) ?? '') && isModal(dialog)) dialog.close()
            }
        }
        fixBatchUnits(data.batch as DomBatch, m.nodeOf)
        keepScrollOwner(frame, () => m.applyRemote(data.batch as DomBatch))
        repaintCanvases(frame.name)
        if (modalIds) {
            for (const id of modalIds) {
                const dialog = m.nodeOf.get(id) as HTMLDialogElement | undefined
                if (dialog?.localName !== 'dialog' || !dialog.isConnected || !dialog.open || isModal(dialog)) continue
                // showModal rejects an element already open as a plain dialog.
                dialog.open = false
                try { dialog.showModal() } catch { dialog.open = true }
            }
        }
        return
    }
    if (data?.kind === 'scroll' && typeof data.id === 'string') {
        const doc = frame.el.contentDocument
        const el = (data.id === 'doc' ? doc?.scrollingElement : m.nodeOf.get(data.id)) as Element | null | undefined
        if (!el) return
        // The user's own scrolling wins over what the core reports meanwhile.
        if (Date.now() - (frame.userScrolled.get(el) ?? 0) < 400) return
        const top = Number(data.top) || 0
        const left = Number(data.left) || 0
        frame.fromCore.set(el, { top, left })
        // At once: the steps of a CSS smooth scroll would look like the user's own.
        if (typeof el.scrollTo === 'function') el.scrollTo({ top, left, behavior: 'instant' })
        else { el.scrollTop = top; el.scrollLeft = left }
        return
    }
    if (data?.kind === 'wants' && Array.isArray(data.types)) {
        for (const type of data.types) frame.wants.add(String(type))
        return
    }
    if (data?.kind === 'wheel-taken' && typeof data.id === 'string') {
        const el = m.nodeOf.get(data.id) as Element | undefined
        if (el && data.taken) frame.wheelTaken.add(el)
        else if (el) frame.wheelTaken.delete(el)
        return
    }
    if ((data?.kind === 'focus' || data?.kind === 'blur') && typeof data.id === 'string') {
        const el = m.nodeOf.get(data.id) as HTMLElement | undefined
        if (data.kind === 'focus') focusForPlugin(frame, el, data.sel, !!data.preventScroll)
        else el?.blur?.()
        return
    }
    if (data?.kind === 'keeps-focus' && typeof data.id === 'string') {
        const el = m.nodeOf.get(data.id) as Element | undefined
        if (!el) return
        if (!data.keeps) {
            frame.keepsFocus.delete(el)
            return
        }
        frame.keepsFocus.add(el)
        const field = typeof data.field === 'string' ? m.nodeOf.get(data.field) as HTMLElement | undefined : undefined
        if (field) focusForPlugin(frame, field, data.sel, true)
        return
    }
    if (data?.kind === 'props' && data.props && typeof data.props === 'object') {
        const active = frame.el.contentDocument?.activeElement
        // An answer to the user's latest edit may change what they typed.
        const current = data.n === frame.edits && !frame.edit && !frame.composing
        for (const [id, v] of Object.entries(data.props as Record<string, string>)) {
            const el = m.nodeOf.get(id) as any
            if (!el) continue
            if (el.type === 'checkbox' || el.type === 'radio') {
                el.checked = v === '1'
                continue
            }
            if (!('value' in el)) continue
            // Not under the user's fingers: what they type is newer.
            if (!current && (el === active || el === frame.edit?.field || el === frame.composing ||
                el.getRootNode?.().activeElement === el)) {
                if (data.n === frame.edits) frame.held.set(el, { value: v, edits: data.n })
                continue
            }
            setFieldValue(el, v)
        }
        if (data.sel && current) showFrameSelection(frame, data.sel)
    }
}

// The element actually hit, also inside a shadow tree (e.target is retargeted
// to the shadow host for listeners outside it).
function eventTarget(e: Event): any {
    return (e.composedPath?.()[0] ?? e.target) as any
}

// Setting a value moves the caret to the end; keep it where it was.
function setFieldValue(el: any, value: string) {
    if (el.value === value) return
    let start: number | null = null
    let end: number | null = null
    if (el.getRootNode?.().activeElement === el) {
        try { start = el.selectionStart; end = el.selectionEnd } catch {}
    }
    el.value = value
    if (typeof start === 'number') {
        try { el.setSelectionRange(start, end) } catch {}
    }
}

function applyHeldValue(frame: PhoneFrame, el: Element) {
    const held = frame.held.get(el)
    frame.held.delete(el)
    if (held && held.edits === frame.edits && !frame.edit && !frame.composing) setFieldValue(el, held.value)
}

function isEditable(el: any): el is HTMLElement {
    return el?.isContentEditable === true
}

function deepActive(doc: Document | null | undefined): any {
    let el = doc?.activeElement ?? null
    while (el?.shadowRoot?.activeElement) el = el.shadowRoot.activeElement
    return el && el !== doc?.body ? el : null
}

// Where the caret is, in terms both sides know (see readSelection in frameMirror).
function frameSelection(frame: PhoneFrame): Record<string, unknown> | null {
    const doc = frame.el.contentDocument
    const el = deepActive(doc)
    const id = el && frame.mirror?.getId(el)
    if (!id) return null
    if (el.localName === 'textarea' || (el.localName === 'input' && el.type !== 'file')) {
        try {
            return typeof el.selectionStart === 'number' ? { t: id, s: el.selectionStart, e: el.selectionEnd, d: el.selectionDirection ?? 'none' } : null
        } catch { return null }
    }
    if (!isEditable(el)) return null
    const sel = doc!.getSelection()
    if (!sel?.anchorNode || !sel.focusNode || !el.contains(sel.anchorNode) || !el.contains(sel.focusNode)) return null
    const a = frame.mirror!.pointOf(sel.anchorNode, sel.anchorOffset)
    const f = frame.mirror!.pointOf(sel.focusNode, sel.focusOffset)
    return a && f ? { t: id, a, f } : null
}

// The caret when it moved since it was last sent.
function movedSelection(frame: PhoneFrame): Record<string, unknown> | undefined {
    const sel = frameSelection(frame)
    const text = JSON.stringify(sel)
    if (!sel || text === frame.lastSelection) return undefined
    frame.lastSelection = text
    return sel
}

// The core already has this focus and caret: nothing to tell it.
function focusForPlugin(frame: PhoneFrame, el: HTMLElement | undefined, sel: any, preventScroll: boolean) {
    if (!el?.focus) return
    frame.focusing = true
    try {
        el.focus({ preventScroll })
    } finally {
        frame.focusing = false
    }
    watchEditable(frame, el)
    if (sel) showFrameSelection(frame, sel)
    frame.lastSelection = JSON.stringify(frameSelection(frame))
}

function showFrameSelection(frame: PhoneFrame, sel: any) {
    const el = frame.mirror?.nodeOf.get(sel.t) as any
    const doc = frame.el.contentDocument
    if (!el || deepActive(doc) !== el) return
    try {
        if (typeof sel.s === 'number') el.setSelectionRange(sel.s, sel.e, sel.d)
        else {
            const a = frame.mirror!.pointAt(sel.a)
            const f = frame.mirror!.pointAt(sel.f)
            if (a && f) doc!.getSelection()?.setBaseAndExtent(a.node, a.offset, f.node, f.offset)
        }
    } catch {}
    frame.lastSelection = JSON.stringify(frameSelection(frame))
}

function onFrameSelection(frame: PhoneFrame) {
    clearTimeout(frame.selectionTimer)
    frame.selectionTimer = setTimeout(() => {
        // Typing carries the caret with it.
        if (frame.edit || frame.composing || frames.get(frame.name) !== frame) return
        const sel = movedSelection(frame)
        if (sel) send({ op: 'fev', frame: frame.name, evType: 'select', target: sel.t, sel })
    }, 80)
}

function watchEditable(frame: PhoneFrame, el: Element) {
    if (!isEditable(el) || frame.watched.has(el)) return
    frame.watched.add(el)
    frame.mirror?.watch(el)
}

type FrameEdit = {
    field: HTMLElement
    target: string
    started: number
    keys: Record<string, unknown>[]
    inputAt?: number
    inputType?: string
    data?: string | null
    timer?: ReturnType<typeof setTimeout>
}

function cancelFrameEdit(frame: PhoneFrame) {
    clearTimeout(frame.edit?.timer)
    frame.edit = undefined
    frame.composing = undefined
}

function flushFrameEdit(frame: PhoneFrame) {
    const edit = frame.edit
    if (!edit || frame.composing === edit.field) return
    clearTimeout(edit.timer)
    frame.edit = undefined
    const { target, keys, inputAt } = edit
    const field = edit.field as HTMLInputElement
    if (!field.isConnected || frame.mirror?.nodeOf.get(target) !== field || frames.get(frame.name) !== frame) return
    // Read the value and length flags together, once, after the final edit.
    if (inputAt !== undefined) {
        const input: Record<string, unknown> = { evType: 'input', n: ++frame.edits }
        const typed = isEditable(edit.field)
        if (typed) frame.mirror!.flush()
        else input.value = field.value
        const sel = movedSelection(frame)
        if (sel) input.sel = sel
        if (edit.inputType) input.inputType = edit.inputType
        if (typeof edit.data === 'string') input.data = edit.data
        if (field.validity?.tooShort) input.tooShort = true
        if (field.validity?.tooLong) input.tooLong = true
        keys.splice(inputAt, 0, input)
    }
    if (keys.length === 1) send({ op: 'fev', frame: frame.name, target, ...keys[0] })
    else if (keys.length) send({ op: 'frame-edit', frame: frame.name, target, events: keys })
}

// Buffer typing in text and number fields. Preserve key callbacks in the same packet
// as the latest value. Shortcuts, Enter and pointer actions are ordering barriers.
function bufferFrameEdit(frame: PhoneFrame, e: Event, field: any): boolean {
    if (frame.edit && frame.edit.field !== field) flushFrameEdit(frame)
    const text = isEditable(field) || field?.localName === 'textarea' || (field?.localName === 'input' &&
        ['text', 'search', 'email', 'url', 'tel', 'password', 'number'].includes(field.type))
    const keyboard = e.type === 'keydown' || e.type === 'keyup'
    const key = e as KeyboardEvent
    if (text && e.type === 'compositionstart') {
        flushFrameEdit(frame)
        frame.composing = field
        return true
    }
    if (text && (keyboard || e.type === 'input') &&
        (frame.composing === field || key.isComposing || key.keyCode === 229)) return true
    const ordinaryKey = keyboard && !key.ctrlKey && !key.altKey && !key.metaKey &&
        (key.key?.length === 1 || key.key === 'Backspace' || key.key === 'Delete')
    if (text && (e.type === 'input' || e.type === 'compositionend' || ordinaryKey)) {
        if (e.type === 'compositionend') {
            frame.composing = undefined
            applyHeldValue(frame, field)
        }
        const target = frame.mirror?.getId(field)
        if (!target || !isOpen()) return true
        if (ordinaryKey && field.type === 'password') return true
        const edit: FrameEdit = frame.edit ??= { field, target, keys: [], started: Date.now() }
        if (ordinaryKey) {
            edit.keys.push({ evType: e.type, key: key.key, code: key.code, repeat: key.repeat, shiftKey: key.shiftKey })
        } else {
            edit.inputAt = edit.keys.length
            edit.inputType = (e as InputEvent).inputType || 'insertText'
            edit.data = (e as InputEvent).data
        }
        clearTimeout(edit.timer)
        const search = field.type === 'search' || field.getAttribute('role') === 'searchbox'
        const delay = Math.min(search ? 75 : 250, (search ? 150 : 750) - (Date.now() - edit.started))
        if (delay <= 0 || edit.keys.length >= 64) flushFrameEdit(frame)
        else edit.timer = setTimeout(() => flushFrameEdit(frame), delay)
        return true
    }
    flushFrameEdit(frame)
    return e.type === 'compositionstart' || e.type === 'compositionend'
}

function onFrameFocus(frame: PhoneFrame, e: FocusEvent, t: any) {
    if (frame.focusing) {
        if (e.type === 'focusout') applyHeldValue(frame, t)
        return
    }
    const target = frame.mirror?.getId(t)
    if (e.type === 'focusin') {
        watchEditable(frame, t)
        if (target) send({ op: 'fev', frame: frame.name, evType: 'focus', target, sel: movedSelection(frame) })
        return
    }
    applyHeldValue(frame, t)
    // Focus going to another element is told by that one.
    if (target && !e.relatedTarget) send({ op: 'fev', frame: frame.name, evType: 'blur', target })
}

function onFrameOver(frame: PhoneFrame, e: PointerEvent) {
    if (!frame.wants.has('over') || !frame.mirror) return
    send({
        op: 'fev', frame: frame.name, evType: e.type,
        target: frameIdOf(frame, eventTarget(e)), related: frameIdOf(frame, e.relatedTarget as Node | null),
        x: e.clientX, y: e.clientY, buttons: e.buttons, pointerId: e.pointerId, pointerType: e.pointerType,
        altKey: e.altKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, metaKey: e.metaKey,
    })
}

// Several turns of the wheel within one screen update go as one.
const pendingWheel = new Map<string, { x: number; y: number }>()

function onFrameWheel(frame: PhoneFrame, e: WheelEvent) {
    if (!frame.wants.has('wheel') || !frame.mirror) return
    const node = eventTarget(e) as Element
    const target = frameIdOf(frame, node)
    const taken = !!target && frame.wheelTaken.has(frame.mirror.nodeOf.get(target) as Element)
    if (taken && e.cancelable) e.preventDefault()
    const key = `${frame.name}:wheel:${target}`
    const sum = pendingWheel.get(key) ?? { x: 0, y: 0 }
    sum.x += e.deltaX
    sum.y += e.deltaY
    pendingWheel.set(key, sum)
    const payload = {
        op: 'fev', frame: frame.name, evType: 'wheel', target, taken,
        x: e.clientX, y: e.clientY, buttons: e.buttons, deltaMode: e.deltaMode,
        altKey: e.altKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, metaKey: e.metaKey,
    }
    queueMove(key, () => {
        pendingWheel.delete(key)
        send({ ...payload, deltaX: sum.x, deltaY: sum.y })
    })
}

// A plugin that listens for pasting decides itself what comes of it.
function onFramePaste(frame: PhoneFrame, e: ClipboardEvent) {
    const data = e.clipboardData
    if (!frame.wants.has('paste') || !frame.mirror || !data) return
    const target = frameIdOf(frame, eventTarget(e))
    if (!target) return
    const files = Array.from(data.files ?? [])
    const at = { target, sel: undefined as unknown, text: data.getData('text/plain'), html: data.getData('text/html') }
    if (!files.length && !at.text && !at.html) return
    e.preventDefault()
    flushFrameEdit(frame)
    at.sel = movedSelection(frame)
    if (!files.length) {
        send({ op: 'fev', frame: frame.name, evType: 'paste', ...at })
        return
    }
    if (at.sel) send({ op: 'fev', frame: frame.name, evType: 'select', target, sel: at.sel })
    if (!tooManyBytes(files)) sendFilesTo(frame.name, `paste-${++dropSeq}`, files, { paste: at })
}

function sendFilesTo(name: string, reqId: string, files: File[], where: { drop?: object; paste?: object }, failed?: () => void) {
    const transfer = { frame: name }
    fileTransfers.add(transfer)
    void sendPickedFiles(transfer, reqId, files, where).catch(() => {
        if (!fileTransfers.has(transfer)) return
        send({ op: 'file-pick', frame: name, reqId, files: null })
        failed?.()
    }).finally(() => fileTransfers.delete(transfer))
}

function onFrameEvent(frame: PhoneFrame, e: Event) {
    const t = eventTarget(e)
    if (frames.get(frame.name) !== frame || bufferFrameEdit(frame, e, t)) return
    if (e.type === 'focusin' || e.type === 'focusout') {
        onFrameFocus(frame, e as FocusEvent, t)
        return
    }
    if (e.type === 'pointerup' || e.type === 'keydown') wakeFrameAudio()
    if (e.type === 'pointerdown') {
        frame.pressed++
        frame.ownDrag = false
    } else if (e.type === 'pointerup' || e.type === 'pointercancel') {
        flushQueuedMove(`${frame.name}:pointermove`)
        frame.pressed = Math.max(0, frame.pressed - 1)
    } else if (e.type === 'mouseup') {
        flushQueuedMove(`${frame.name}:mousemove`)
    }
    if (e.type === 'mousedown' && frame.keepsFocus.has(t)) e.preventDefault()
    // Links and forms would navigate this frame away; the core acts on them.
    if (e.type === 'cancel') {
        if (t?.localName !== 'dialog') return
        // The plugin may veto dismissal. Wait for its next DOM update.
        e.preventDefault()
    }
    if (e.type === 'submit') e.preventDefault()
    if (e.type === 'click' && t?.closest?.('a')) e.preventDefault()
    // The core asks for the files when it gets the click (op 'pick-file').
    if (e.type === 'click' && t?.localName === 'input' && t.type === 'file') e.preventDefault()
    if (!frame.mirror) return
    if (e.type === 'submit') {
        const submitter = (e as SubmitEvent).submitter ?? null
        send({
            op: 'fev',
            frame: frame.name,
            evType: 'submit',
            target: frameIdOf(frame, t as Node | null),
            submitter: frameIdOf(frame, submitter),
        })
        return
    }
    // A label (or non-interactive child inside it) passes its click on to its
    // control; forwarding only the control click avoids double-toggling.
    if (e.type === 'click') {
        const label = t?.closest?.('label') as HTMLLabelElement | null
        const control = label?.control as HTMLInputElement | null | undefined
        if (
            control &&
            !control.disabled &&
            t !== control &&
            !control.contains(t) &&
            !t?.closest?.('a, button, input, select, textarea')
        ) return
        if (t?.type === 'checkbox' || t?.type === 'radio') {
            frame.clickedCheckable.add(t)
            setTimeout(() => frame.clickedCheckable.delete(t), 0)
        }
    }
    // A click-driven checkbox/radio follows the click itself in the core;
    // keyboard-driven changes (e.g. radio arrow keys) have no click and sync via change.
    const isCheckable = t?.type === 'checkbox' || t?.type === 'radio'
    if (isCheckable && (e.type === 'input' || (e.type === 'change' && frame.clickedCheckable.has(t)))) return
    const id = frameIdOf(frame, t as Node | null)
    const me = e as PointerEvent & KeyboardEvent
    const msg: Record<string, unknown> = {
        op: 'fev',
        frame: frame.name,
        evType: e.type,
        target: id,
        x: me.clientX ?? 0,
        y: me.clientY ?? 0,
        button: me.button ?? 0,
        buttons: me.buttons ?? 0,
        altKey: !!me.altKey,
        ctrlKey: !!me.ctrlKey,
        shiftKey: !!me.shiftKey,
        metaKey: !!me.metaKey,
        pointerType: me.pointerType,
        pointerId: me.pointerId,
    }
    if (e.type === 'click' || e.type === 'dblclick' || e.type === 'mousedown' || e.type === 'mouseup') {
        msg.detail = typeof me.detail === 'number' ? me.detail : 0
    }
    if (e.type === 'keydown' || e.type === 'keyup') {
        msg.key = me.key
        msg.code = me.code
        msg.repeat = !!me.repeat
        msg.isComposing = !!me.isComposing
    }
    const sel = movedSelection(frame)
    if (sel) msg.sel = sel
    if (e.type === 'input' || e.type === 'change') {
        if (!isCheckable) msg.n = ++frame.edits
        if (isCheckable) msg.checked = !!t?.checked
        else {
            msg.value = String(t?.value ?? '')
            const validity = t?.validity
            if (validity) {
                if (validity.tooShort) msg.tooShort = true
                if (validity.tooLong) msg.tooLong = true
            }
        }
    }
    send(msg)
}

async function saveDownload(name: string, url: string) {
    if (!url || !/^(data:|https?:|\/)/i.test(url)) return
    try {
        if (url.startsWith('data:')) {
            const blob = await (await fetch(url)).blob()
            await downloadFile(name, new Uint8Array(await blob.arrayBuffer()))
            return
        }
        const a = document.createElement('a')
        a.href = url
        a.download = name
        document.body.appendChild(a)
        a.click()
        a.remove()
    } catch (err) {
        console.warn('[pluginUi] download failed', err)
    }
}

// ---- big files, copied text and sounds from plugin frames ----

const incomingFiles = new Map<string, { name: string; type: string; parts: Blob[] }>()

// True when the message was one of these.
function receiveFramePiece(frame: string, data: any): boolean {
    const key = `${frame}:${data?.reqId}`
    switch (data?.kind) {
        case 'file-start':
            incomingFiles.set(key, { name: String(data.name ?? 'download'), type: String(data.type ?? ''), parts: [] })
            return true
        case 'file-piece': {
            const piece = dataUrlBlob(`data:application/octet-stream;base64,${data.data}`)
            if (piece) incomingFiles.get(key)?.parts.push(piece)
            send({ op: 'file-taken', frame, reqId: data.reqId })
            return true
        }
        case 'file-end': {
            const file = incomingFiles.get(key)
            incomingFiles.delete(key)
            if (file) saveBlob(file.name, new Blob(file.parts, { type: file.type }))
            return true
        }
        case 'copy':
            void copyForPlugin(String(data.text ?? ''), String(data.html ?? ''))
            return true
        case 'media':
            playFrameMedia(frame, data)
            return true
        case 'media-source':
            keepMediaSource(frame, data)
            return true
        case 'pcm':
            playFramePcm(frame, data)
            return true
    }
    return false
}

function saveBlob(name: string, blob: Blob) {
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = name
    document.body.appendChild(a)
    a.click()
    a.remove()
    setTimeout(() => URL.revokeObjectURL(url), 60_000)
}

function copyByCommand(text: string, html: string): boolean {
    const area = document.createElement('textarea')
    area.value = text || ' '
    area.style.cssText = 'position:fixed;top:0;left:0;opacity:0'
    const onCopy = (e: ClipboardEvent) => {
        e.preventDefault()
        e.stopImmediatePropagation()
        e.clipboardData?.setData('text/plain', text)
        if (html) e.clipboardData?.setData('text/html', html)
    }
    const focused = document.activeElement as HTMLElement | null
    document.body.appendChild(area)
    document.addEventListener('copy', onCopy, true)
    try {
        area.select()
        return document.execCommand('copy')
    } catch {
        return false
    } finally {
        document.removeEventListener('copy', onCopy, true)
        area.remove()
        focused?.focus?.({ preventScroll: true })
    }
}

async function copyForPlugin(text: string, html: string) {
    try {
        if (html && typeof ClipboardItem !== 'undefined' && navigator.clipboard?.write) {
            await navigator.clipboard.write([new ClipboardItem({
                'text/plain': new Blob([text], { type: 'text/plain' }),
                'text/html': new Blob([html], { type: 'text/html' }),
            })])
            return
        }
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text)
            return
        }
    } catch {}
    if (copyByCommand(text, html)) return
    // This browser copies only during a tap, and the plugin's answer came after it.
    const copy = await alertConfirm(language.pluginCopyConfirm)
    if (copy && !copyByCommand(text, html)) await navigator.clipboard?.writeText(text).catch(() => {})
}

type FrameMedia = { el: HTMLMediaElement; url: string }
const frameMedia = new Map<string, FrameMedia>()
const mediaSources = new Map<string, string>()
const mediaWaiting = new Map<string, any>()

function keepMediaSource(frame: string, data: any) {
    if (typeof data.src !== 'string' || !/^(data:|https?:|\/)/i.test(data.src)) return
    const key = `${frame}:${data.source}`
    const blob = data.src.startsWith('data:') ? dataUrlBlob(data.src) : null
    mediaSources.set(key, blob ? URL.createObjectURL(blob) : data.src)
    if (mediaSources.size > 96) {
        const [oldest, url] = mediaSources.entries().next().value!
        mediaSources.delete(oldest)
        if (url.startsWith('blob:')) setTimeout(() => URL.revokeObjectURL(url), 60_000)
    }
    const waiting = mediaWaiting.get(key)
    mediaWaiting.delete(key)
    if (waiting) playFrameMedia(frame, waiting)
}

function playFrameMedia(frame: string, data: any) {
    if (data.src) keepMediaSource(frame, data)
    const key = `${frame}:${data.id}`
    let media = frameMedia.get(key)
    if (!data.playing) {
        mediaWaiting.delete(`${frame}:${data.source}`)
        media?.el.pause()
        return
    }
    const url = mediaSources.get(`${frame}:${data.source}`)
    if (!url) {
        mediaWaiting.set(`${frame}:${data.source}`, data)
        send({ op: 'media-source', frame, source: data.source })
        return
    }
    const shown = typeof data.node === 'string' ? frames.get(frame)?.mirror?.nodeOf.get(data.node) as HTMLMediaElement | undefined : undefined
    if (!media || media.url !== url || (shown && media.el !== shown)) {
        media?.el.pause()
        media = { el: shown && typeof shown.play === 'function' ? shown : new Audio(url), url }
        const own = media
        own.el.addEventListener('ended', () => { if (frameMedia.get(key) === own) frameMedia.delete(key) }, { once: true })
        frameMedia.set(key, media)
    }
    const { el } = media
    el.volume = Math.max(0, Math.min(1, Number(data.volume) || 0))
    el.muted = !!data.muted
    el.loop = !!data.loop
    el.playbackRate = Number(data.rate) || 1
    const time = Number(data.time) || 0
    if (Math.abs(el.currentTime - time) > 0.4) el.currentTime = time
    if (el.paused) void el.play().catch(() => {})
}

let pcmContext: AudioContext | null = null
const pcmNext = new Map<string, number>()

function wakeFrameAudio() {
    if (pcmContext?.state === 'suspended') void pcmContext.resume().catch(() => {})
}

function playFramePcm(frame: string, data: any) {
    try {
        pcmContext ??= new AudioContext()
        wakeFrameAudio()
        const bin = atob(String(data.data ?? ''))
        const bytes = new Uint8Array(bin.length)
        for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i)
        const pcm = new Int16Array(bytes.buffer)
        const buffer = pcmContext.createBuffer(2, pcm.length / 2, Number(data.rate) || 48000)
        for (let ch = 0; ch < 2; ch++) {
            const out = buffer.getChannelData(ch)
            for (let i = 0; i < out.length; i++) out[i] = pcm[2 * i + ch] / 32768
        }
        const key = `${frame}:${data.id}`
        const now = pcmContext.currentTime
        const next = pcmNext.get(key) ?? 0
        // Pieces follow each other without a gap; after a pause there is a little room for late ones.
        const at = next > now ? next : now + 0.08
        if (at > now + 1) return // far behind: catch up
        const source = pcmContext.createBufferSource()
        source.buffer = buffer
        source.connect(pcmContext.destination)
        source.start(at)
        pcmNext.set(key, at + buffer.duration)
    } catch {}
}

// The plugin is gone, or the core started again.
function stopFrameSounds(frame?: string) {
    for (const [key, media] of frameMedia) {
        if (frame !== undefined && !key.startsWith(`${frame}:`)) continue
        media.el.pause()
        frameMedia.delete(key)
    }
    for (const map of [mediaSources, mediaWaiting, incomingFiles, pcmNext] as Map<string, any>[]) {
        for (const [key, value] of map) {
            if (frame !== undefined && !key.startsWith(`${frame}:`)) continue
            map.delete(key)
            if (typeof value === 'string' && value.startsWith('blob:')) URL.revokeObjectURL(value)
        }
    }
}

// ---- plugin alerts ----

function showAlert(msg: any) {
    const text = String(msg.msg ?? '')
    if (msg.kind === 'confirm') {
        void alertConfirm(text).then((ok) => send({ op: 'alert-result', reqId: msg.reqId, answer: ok ? 'yes' : 'no' }))
        return
    }
    if (msg.kind === 'error') alertError(text)
    else alertNormal(text)
}

function frameIdOf(frame: PhoneFrame, node: Node | null): string | undefined {
    let id: string | undefined
    for (let n = node; n && !id; n = n.parentNode ?? (n.nodeType === 11 ? (n as ShadowRoot).host : null)) {
        id = frame.mirror?.getId(n)
    }
    return id
}

// Touch targets are retargeted to the shadow host too; look inside.
function deepTouchTarget(t: Touch): Node | null {
    let el = t.target as Element | null
    for (let i = 0; i < 8 && el?.shadowRoot; i++) {
        const inner = el.shadowRoot.elementFromPoint(t.clientX, t.clientY)
        if (!inner || inner === el) break
        el = inner
    }
    return el
}

function onFrameMove(frame: PhoneFrame, e: Event) {
    const me = e as PointerEvent
    if (!frame.mirror || (frame.pressed <= 0 && !(me.buttons > 0) && !frame.wants.has('move'))) return
    const payload = {
        op: 'fev',
        frame: frame.name,
        evType: e.type,
        target: frameIdOf(frame, eventTarget(e) as Node),
        x: me.clientX ?? 0,
        y: me.clientY ?? 0,
        buttons: me.buttons ?? 0,
        pointerId: me.pointerId,
        pointerType: me.pointerType,
    }
    queueMove(`${frame.name}:${e.type}`, () => send(payload))
}

// Files dragged in from outside. The hover events let the plugin mark its drop
// area; the files themselves follow the drop the way picked files do.
function onFrameDrag(frame: PhoneFrame, e: DragEvent) {
    if (e.type === 'dragstart' || e.type === 'dragend') {
        flushFrameEdit(frame)
        flushQueuedMove(`${frame.name}:dragover`)
        frame.ownDrag = e.type === 'dragstart'
        // Some browsers drag nothing that carries no data.
        if (frame.ownDrag && !e.dataTransfer?.types.length) {
            try { e.dataTransfer?.setData('application/x-plugin-drag', '1') } catch {}
        }
        sendOwnDrag(frame, e)
        return
    }
    const data = e.dataTransfer
    if (frame.ownDrag) {
        // Text dropped into a field is the browser's work.
        const t = eventTarget(e)
        if (t?.localName === 'textarea' || t?.localName === 'input' || isEditable(t)) return
        if (e.type !== 'dragleave') e.preventDefault()
        if (e.type === 'dragover') queueMove(`${frame.name}:dragover`, ownDragSender(frame, e))
        else {
            flushQueuedMove(`${frame.name}:dragover`)
            sendOwnDrag(frame, e)
        }
        return
    }
    if (!data || !Array.from(data.types ?? []).includes('Files')) return
    // Without this the browser would open the file in place of the window.
    if (e.type !== 'dragleave') e.preventDefault()
    if (e.type === 'dragover') data.dropEffect = 'copy'
    if (frames.get(frame.name) !== frame || !frame.mirror) return
    const target = frameIdOf(frame, eventTarget(e) as Node)
    const at = {
        target,
        x: e.clientX ?? 0,
        y: e.clientY ?? 0,
        altKey: !!e.altKey,
        ctrlKey: !!e.ctrlKey,
        shiftKey: !!e.shiftKey,
        metaKey: !!e.metaKey,
    }
    const items = Array.from(data.items ?? []).filter((i) => i.kind === 'file')
    if (e.type !== 'drop') {
        // dragover repeats all the time, also while the pointer rests.
        if (e.type === 'dragover' && frame.fileDragOver === target) return
        frame.fileDragOver = e.type === 'dragover' ? target : undefined
        send({ op: 'fev', frame: frame.name, evType: e.type, ...at, fileTypes: items.map((i) => i.type) })
        return
    }
    frame.fileDragOver = undefined
    flushFrameEdit(frame)
    // The items are readable only during the event. A folder has no content to send.
    const files = items.filter((i) => !i.webkitGetAsEntry?.()?.isDirectory).map((i) => i.getAsFile()).filter((f): f is File => !!f)
    // Take back the hover when no drop will follow.
    const leave = () => send({ op: 'fev', frame: frame.name, evType: 'dragleave', ...at, fileTypes: [] })
    if (!files.length || tooManyBytes(files)) {
        leave()
        return
    }
    sendFilesTo(frame.name, `drop-${++dropSeq}`, files, { drop: at }, leave)
}

// Something of the window itself is dragged: the plugin gets every step.
function ownDragSender(frame: PhoneFrame, e: DragEvent) {
    const msg = {
        op: 'fev', frame: frame.name, evType: e.type, own: true, target: frameIdOf(frame, eventTarget(e) as Node),
        x: e.clientX, y: e.clientY, altKey: e.altKey, ctrlKey: e.ctrlKey, shiftKey: e.shiftKey, metaKey: e.metaKey,
    }
    return () => { if (frames.get(frame.name) === frame) send(msg) }
}

function sendOwnDrag(frame: PhoneFrame, e: DragEvent) {
    ownDragSender(frame, e)()
}

function onFrameTouch(frame: PhoneFrame, e: TouchEvent) {
    if (!frame.mirror) return
    if (e.type === 'touchstart') flushFrameEdit(frame)
    const list = (tl: TouchList) => Array.from(tl).map((t) => ({ id: t.identifier, x: t.clientX, y: t.clientY, target: frameIdOf(frame, deepTouchTarget(t)) }))
    // Snapshot synchronously: TouchList objects are live/mutated before rAF runs.
    const payload = {
        op: 'fev',
        frame: frame.name,
        evType: e.type,
        target: frameIdOf(frame, eventTarget(e) as Node),
        touches: list(e.touches),
        changed: list(e.changedTouches),
        altKey: !!e.altKey,
        ctrlKey: !!e.ctrlKey,
        shiftKey: !!e.shiftKey,
        metaKey: !!e.metaKey,
    }
    if (e.type === 'touchmove') {
        queueMove(`${frame.name}:touchmove`, () => send(payload))
        return
    }
    if (e.type === 'touchend' || e.type === 'touchcancel') {
        flushQueuedMove(`${frame.name}:touchmove`)
    }
    send(payload)
}

function onFrameScroll(frame: PhoneFrame, e: Event) {
    const doc = frame.el.contentDocument
    if (!frame.mirror || !doc) return
    const el = (e.target === doc ? doc.scrollingElement : eventTarget(e)) as Element | null
    if (!el) return
    const expected = frame.fromCore.get(el)
    if (expected && Math.abs(expected.top - el.scrollTop) < 2 && Math.abs(expected.left - el.scrollLeft) < 2) return
    frame.fromCore.delete(el)
    frame.userScrolled.set(el, Date.now())
    if (frame.scrollTimers.has(el)) return
    frame.scrollTimers.set(el, setTimeout(() => {
        frame.scrollTimers.delete(el)
        const id = el === doc.scrollingElement ? 'doc' : frame.mirror?.getId(el)
        if (!id) return
        send({ op: 'fev', frame: frame.name, evType: 'scroll', target: id, top: el.scrollTop, left: el.scrollLeft })
    }, 50))
}

// ---- the phone's device, for plugins that decide by it ----

let lastDevice = ''

function sendDevice(force = false) {
    const mq = (q: string) => {
        try {
            return matchMedia(q).matches
        } catch {
            return false
        }
    }
    const media: Record<string, boolean> = {}
    for (const f of ['pointer', 'any-pointer']) for (const v of ['coarse', 'fine', 'none']) media[`${f}:${v}`] = mq(`(${f}: ${v})`)
    for (const f of ['hover', 'any-hover']) for (const v of ['hover', 'none']) media[`${f}:${v}`] = mq(`(${f}: ${v})`)
    const device = {
        ua: navigator.userAgent,
        platform: navigator.platform,
        maxTouchPoints: navigator.maxTouchPoints ?? 0,
        dpr: window.devicePixelRatio || 1,
        width: window.innerWidth,
        height: window.innerHeight,
        media,
    }
    const json = JSON.stringify(device)
    if (!force && json === lastDevice) return
    if (send({ op: 'device', device })) lastDevice = json
}

// ---- file pickers asked for by plugins ----

const MAX_PICK_BYTES = 500 * 1024 * 1024
const PICK_CHUNK_BYTES = 2 * 1024 * 1024
let dropSeq = 0

function tooManyBytes(files: File[]) {
    if (files.reduce((n, f) => n + f.size, 0) <= MAX_PICK_BYTES) return false
    alertError(`파일이 너무 큽니다 (최대 ${MAX_PICK_BYTES / 1024 / 1024}MB)`)
    return true
}

const isIOS = () => /iPhone|iPad|iPod/i.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)

function toBase64(bytes: Uint8Array) {
    let bin = ''
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000))
    return btoa(bin)
}

// The native picker may answer after its frame is gone or a new session
// has opened another frame with the same name and request numbers.
let activePicker: { frame: string; dismiss: (notify: boolean) => void } | undefined
const fileTransfers = new Set<{ frame: string }>()

function clearFileRequests(frame?: string) {
    if (activePicker && (frame === undefined || activePicker.frame === frame)) activePicker.dismiss(false)
    for (const transfer of fileTransfers) {
        if (frame === undefined || transfer.frame === frame) fileTransfers.delete(transfer)
    }
}

// Files go in pieces, so one message stays small whatever the file size.
// `where` says where dropped or pasted files landed; picked files go to their input.
async function sendPickedFiles(transfer: { frame: string }, reqId: unknown, chosen: File[], where?: { drop?: object; paste?: object }) {
    const frameName = transfer.frame
    const base = { frame: frameName, reqId }
    if (!send({ op: 'file-pick-start', ...base, files: chosen.map((f) => ({ name: f.name, type: f.type, lastModified: f.lastModified, size: f.size })) })) return
    for (let i = 0; i < chosen.length; i++) {
        const f = chosen[i]
        for (let at = 0; at < f.size; at += PICK_CHUNK_BYTES) {
            // Leave the socket room for everything else on it.
            while (fileTransfers.has(transfer) && isOpen() && ws!.bufferedAmount > 4 * PICK_CHUNK_BYTES) await new Promise((r) => setTimeout(r, 30))
            if (!fileTransfers.has(transfer)) return
            const bytes = new Uint8Array(await f.slice(at, at + PICK_CHUNK_BYTES).arrayBuffer())
            if (!fileTransfers.has(transfer)) return
            if (!send({ op: 'file-pick-chunk', ...base, file: i, data: toBase64(bytes) })) return
        }
    }
    send({ op: 'file-pick-end', ...base, ...where })
}

// A picker opens only from the user's own tap. Elsewhere the tap that made
// the plugin ask still counts when the request arrives; iPhone does not
// keep it that long, so there a bar asks for one more tap.
function showFilePicker(frameName: string, req: any) {
    activePicker?.dismiss(true)
    const input = document.createElement('input')
    input.type = 'file'
    input.accept = String(req.accept ?? '')
    input.multiple = !!req.multiple
    let sheet: HTMLElement | null = null
    const sendCancellation = () => send({ op: 'file-pick', frame: frameName, reqId: req.reqId, files: null })
    const picker = {
        frame: frameName,
        dismiss(notify: boolean) {
            if (activePicker !== picker) return
            activePicker = undefined
            sheet?.remove()
            if (notify) sendCancellation()
        },
    }
    activePicker = picker
    const finish = (files: File[] | null) => {
        if (activePicker !== picker) return
        picker.dismiss(!files)
        if (!files) return
        const transfer = { frame: frameName }
        fileTransfers.add(transfer)
        void sendPickedFiles(transfer, req.reqId, files).catch(() => {
            if (fileTransfers.has(transfer)) sendCancellation()
        }).finally(() => fileTransfers.delete(transfer))
    }
    input.addEventListener('cancel', () => finish(null))
    input.addEventListener('change', () => {
        if (activePicker !== picker) return
        const chosen = Array.from(input.files ?? [])
        if (!chosen.length) return finish(null)
        if (tooManyBytes(chosen)) return finish(null)
        finish(chosen)
    })

    const activation = (navigator as any).userActivation
    if (!isIOS() && (activation?.isActive ?? true)) {
        input.click()
        return
    }

    sheet = document.createElement('div')
    sheet.id = 'pui-file-sheet'
    sheet.style.cssText = 'position:fixed;left:12px;right:12px;bottom:24px;z-index:2000;display:flex;gap:8px;align-items:center;padding:10px 12px;border-radius:12px;background:#222;color:#eee;box-shadow:0 4px 16px #0008;font-size:14px'
    const label = document.createElement('span')
    label.textContent = '플러그인이 파일을 요청했습니다'
    label.style.cssText = 'flex:1;min-width:0'
    const pick = document.createElement('button')
    pick.textContent = '파일 고르기'
    const cancel = document.createElement('button')
    cancel.textContent = '취소'
    for (const b of [pick, cancel]) b.style.cssText = 'flex:none;white-space:nowrap;padding:6px 10px;border-radius:8px;border:1px solid #555;background:#333;color:#eee'
    sheet.append(label, pick, cancel)
    cancel.addEventListener('click', () => finish(null))
    pick.addEventListener('click', () => input.click())
    document.body.appendChild(sheet)
}
