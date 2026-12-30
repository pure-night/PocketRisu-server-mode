import { afterAll, beforeAll, expect, test, vi } from 'vitest'
import { get, writable } from 'svelte/store'
import { beginJobCall } from './phoneCall'
import type { ChatPanelDef, MenuDef } from '../stores.svelte'
import { LLMFlags, LLMFormat, LLMProvider, LLMTokenizer, type LLMModel } from '../model/types'
import { getModelInfo, getModelList } from '../model/modellist'
import { customProviderStore, customV3ProviderMetaStore, localProviderNames } from '../plugins/pluginProviders.svelte'
import { chatDisplayLookup, displayRecovered, displayViaCore, isServerPluginUiEnabled, startPluginUiClient } from './pluginUiClient'
import {
    getPluginShadowDocument, handlePluginUiMessage, phoneElementCommand, providerListChanged, pluginFrameShown, pluginFrameRemoved,
    setPluginUiDisplayLookup, setServerChatScreen,
    setPluginUiContextHandler, setPluginUiSender, setRootKeyEvents, setPluginUiCoreJobChat, getPinnedPhoneIndices, setPluginUiDisplayRunner,
} from './pluginUiCore'

const chat = $state<MenuDef[]>([])
const settings = $state<MenuDef[]>([])
const panels = $state<ChatPanelDef[]>([])
const selected = writable(-1)
const reloadGui = writable(0)
const downloadSpy = vi.fn()
vi.mock('../stores.svelte', () => ({
    get additionalChatMenu() { return chat },
    get additionalSettingsMenu() { return settings },
    get chatPanelStore() { return panels },
    get selectedCharID() { return selected },
    get ReloadGUIPointer() { return reloadGui },
    chatDeselected: writable(false),
    alertStore: writable({ type: 'none' }),
    additionalHamburgerMenu: [], additionalFloatingActionButtons: [],
    DBState: { db: { characters: [{ chaId: 'c', chatPage: 0, chats: [{ id: 'b', message: [
        { role: 'char', chatId: 'out', data: 'answer' },
    ] }] }] } },
}))
vi.mock('../storage/database.svelte', () => ({ getDatabase: () => ({}) }))
vi.mock('../globalApi.svelte', () => ({
    forageStorage: { createAuth: async () => '' },
    downloadFile: (...args: unknown[]) => downloadSpy(...args),
}))
vi.mock('../storage/persistentKv', () => ({ writePersistentJson: async () => {} }))
vi.mock('../plugins/pluginSafeClass', () => ({ syncSafeLocalStorage: async () => {} }))
vi.mock('../platform', () => ({ isNodeServer: true }))
vi.mock('../alert', () => ({ alertError: vi.fn() }))
vi.mock('src/lang', () => ({ language: { pluginUiConfigFailed: 'configuration unavailable' } }))

let socket: PhoneSocket
const outgoing: Record<string, unknown>[] = []
const incoming: Record<string, unknown>[] = []
class PhoneSocket extends EventTarget {
    static OPEN = 1
    readyState = 1
    constructor() {
        super()
        socket = this
    }
    send(raw: string) {
        outgoing.push(JSON.parse(raw))
    }
    close() {
        this.readyState = 3
    }
    receive(message: object) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify({ type: 'pui', ...message }) }))
    }
}

beforeAll(async () => {
    vi.useFakeTimers()
    vi.stubGlobal('WebSocket', PhoneSocket)
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ ticket: 'test', enabled: true })))
    vi.stubGlobal('safeStructuredClone', structuredClone)
    setPluginUiSender(msg => incoming.push(msg))
    startPluginUiClient()
    await vi.advanceTimersByTimeAsync(0)
    socket.dispatchEvent(new Event('open'))
    handlePluginUiMessage(outgoing.find(msg => msg.op === 'batch'))
})

afterAll(() => {
    handlePluginUiMessage({ op: 'phone-gone' })
    vi.useRealTimers()
    vi.unstubAllGlobals()
})

test('a failed config lookup is not a cached permission to run on the phone', async () => {
    vi.mocked(fetch).mockResolvedValueOnce(new Response('', { status: 503 }))
    expect(await isServerPluginUiEnabled()).toBeNull()
    expect(await isServerPluginUiEnabled()).toBe(true)
})

test('an immediately focused and scrolled shadow button receives only subscribed, non-editor keys', () => {
    const doc = getPluginShadowDocument()
    const button = doc.createElement('button')
    button.id = 'game'
    const key = vi.fn()
    doc.addEventListener('keydown', key)
    doc.body.appendChild(button)
    setRootKeyEvents(['keydown'])
    phoneElementCommand(button, 'focus')
    for (const msg of incoming.splice(0)) if (msg.op !== 'menus') socket.receive(msg)
    const phone = document.getElementById('game')!
    expect(document.activeElement).toBe(phone)
    const scroll = vi.fn()
    phone.scrollIntoView = scroll
    phoneElementCommand(button, 'scrollIntoView', { block: 'nearest' })
    const command = incoming.pop()!
    socket.receive(command)
    socket.receive({ ...command, session: 'previous' })
    expect(scroll.mock.calls).toEqual([[{ block: 'nearest' }]])
    const press = (node: Element, type = 'keydown') => node.dispatchEvent(
        new KeyboardEvent(type, { key: 'ArrowDown', code: 'ArrowDown', bubbles: true, repeat: true }),
    )
    outgoing.length = 0
    press(phone)
    press(phone, 'keyup')
    const field = document.createElement('input')
    field.type = 'password'
    document.body.appendChild(field)
    press(field)
    press(document.body)
    const keys = outgoing.filter(msg => msg.op === 'ev')
    expect(keys).toHaveLength(1)
    handlePluginUiMessage(keys[0])
    expect(key).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ key: 'ArrowDown', repeat: true }))
    setRootKeyEvents([])
    socket.receive(incoming.pop()!)
    press(phone)
    expect(outgoing.filter(msg => msg.op === 'ev')).toHaveLength(1)
    field.remove()
})

test('text edits coalesce, search reacts sooner, and composed text arrives before Enter', async () => {
    const frame = 'typing'
    socket.receive({ op: 'frame-open', frame })
    const iframe = document.querySelector('iframe')!
    await vi.advanceTimersByTimeAsync(0)
    iframe.dispatchEvent(new Event('load'))
    socket.receive({ op: 'frame', frame, json: JSON.stringify({ kind: 'batch', batch: {
        seq: 1, ack: 0, snap: true, ch: [{ i: 'body', c: [
            { i: 'note', n: 'textarea' }, { i: 'filter', n: 'input', a: { type: 'search' } },
        ] }],
    } }) })
    const doc = iframe.contentDocument!
    const note = doc.querySelector('textarea')!
    const filter = doc.querySelector('input')!
    const edit = (el: HTMLInputElement | HTMLTextAreaElement, value: string) => {
        el.value = value
        el.dispatchEvent(new Event('input', { bubbles: true }))
    }
    outgoing.length = 0
    for (const key of 'abc') {
        note.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
        edit(note, note.value + key)
        note.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }))
        await vi.advanceTimersByTimeAsync(50)
    }
    const sent = () => outgoing.filter(m => m.frame === frame)
    expect(sent()).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(250)
    expect(sent()).toHaveLength(1)
    const post = vi.fn()
    pluginFrameShown(frame, { contentWindow: { postMessage: post }, style: {} } as any)
    post.mockClear()
    handlePluginUiMessage(sent()[0])
    const events = post.mock.calls.map(([event]) => event)
    expect(events.filter(m => m.evType === 'input')).toMatchObject([{ value: 'abc', target: 'note' }])
    expect(events.filter(m => m.evType === 'keydown').map(m => m.key)).toEqual(['a', 'b', 'c'])
    expect(events.at(-1)).toMatchObject({ evType: 'keyup', key: 'c' })
    pluginFrameRemoved(frame)
    outgoing.length = 0
    edit(filter, 's')
    edit(filter, 'se')
    await vi.advanceTimersByTimeAsync(80)
    expect(sent()).toMatchObject([{ value: 'se', target: 'filter' }])
    note.dispatchEvent(new Event('compositionstart', { bubbles: true }))
    edit(note, 'ㅎ')
    await vi.advanceTimersByTimeAsync(1000)
    note.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', isComposing: true, bubbles: true }))
    expect(sent()).toHaveLength(1)
    note.value = '힣'
    note.dispatchEvent(new Event('compositionend', { bubbles: true }))
    edit(note, '힣')
    note.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }))
    expect(sent().slice(1)).toMatchObject([{ evType: 'input', value: '힣' }, { evType: 'keydown', key: 'Enter' }])
    edit(note, 'later')
    socket.receive({ op: 'frame-close', frame })
    await vi.advanceTimersByTimeAsync(800)
    expect(sent()).toHaveLength(3)
})

test('typing a number sends one final value and preserves stepper changes', async () => {
    const frame = 'numbers'
    socket.receive({ op: 'frame-open', frame })
    const iframe = document.querySelector('iframe')!
    await vi.advanceTimersByTimeAsync(0)
    iframe.dispatchEvent(new Event('load'))
    socket.receive({ op: 'frame', frame, json: JSON.stringify({ kind: 'batch', batch: {
        seq: 1, ack: 0, snap: true, ch: [{ i: 'body', c: [
            { i: 'amount', n: 'input', a: { type: 'number' } },
        ] }],
    } }) })
    const field = iframe.contentDocument!.querySelector('input')!
    outgoing.length = 0
    for (const key of '123') {
        field.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }))
        field.value += key
        field.dispatchEvent(new Event('input', { bubbles: true }))
        field.dispatchEvent(new KeyboardEvent('keyup', { key, bubbles: true }))
        await vi.advanceTimersByTimeAsync(50)
    }
    const sent = () => outgoing.filter(m => m.frame === frame)
    expect(sent()).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(250)
    expect(sent()).toHaveLength(1)
    const events = sent()[0].events
    if (!Array.isArray(events)) throw new Error('Expected a batch of number field events')
    expect(events.filter(e => e.evType === 'input')).toMatchObject([{ evType: 'input', value: '123' }])
    field.value = '124'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    field.dispatchEvent(new Event('change', { bubbles: true }))
    expect(sent().slice(1)).toMatchObject([{ evType: 'input', value: '124' }, { evType: 'change', value: '124' }])
    socket.receive({ op: 'frame-close', frame })
})

test('a frame edit precedes Save and is neither overwritten nor sent as a root shortcut', async () => {
    const frame = 'settings'
    const deliver = (data: object) => socket.receive({ op: 'frame', frame, json: JSON.stringify(data) })
    socket.receive({ op: 'frame-open', frame })
    const iframe = document.querySelector('iframe')!
    await vi.advanceTimersByTimeAsync(0)
    iframe.dispatchEvent(new Event('load'))
    deliver({ kind: 'batch', batch: { seq: 1, ack: 0, snap: true, ch: [{ i: 'body', c: [
        { i: 's1', n: 'textarea' }, { i: 's2', n: 'button' },
    ] }] } })
    const doc = iframe.contentDocument!
    const field = doc.querySelector('textarea')!
    socket.receive({ op: 'root-keys', types: ['keydown'] })
    field.focus()
    outgoing.length = 0
    field.dispatchEvent(new KeyboardEvent('keydown', { key: 'a', bubbles: true }))
    field.value = '새 설정'
    field.dispatchEvent(new Event('input', { bubbles: true }))
    deliver({ kind: 'props', props: { s1: 'old settings' } })
    expect(field.value).toBe('새 설정')
    field.dispatchEvent(new Event('change', { bubbles: true }))
    doc.querySelector('button')!.click()
    expect(outgoing.filter(m => m.op === 'ev' || m.op === 'fev' || m.op === 'frame-edit')).toMatchObject([
        { op: 'frame-edit', frame, target: 's1', events: [
            { evType: 'keydown', key: 'a' }, { evType: 'input', value: '새 설정' },
        ] },
        { op: 'fev', frame, target: 's1', evType: 'change', value: '새 설정' },
        { op: 'fev', frame, target: 's2', evType: 'click' },
    ])
    socket.receive({ op: 'frame-close', frame })
    socket.receive({ op: 'root-keys', types: [] })
})

test('a settings click waits for chat loading and does not run a same-ID chat button or its replacement', async () => {
    const onChat = vi.fn()
    const onSetting = vi.fn()
    const item: MenuDef = { id: 'same', name: 'Example', icon: '', iconType: 'none', callback: onChat }
    chat.push(item)
    settings.push({ ...item, callback: onSetting })
    await vi.advanceTimersByTimeAsync(300)
    const snapshot = incoming.findLast(m => m.op === 'menus')!
    const menus = snapshot.menus as Record<string, { token: number }[]>
    const click = { op: 'menu', id: 'same', menu: 'settings', token: menus.settings[0].token }
    let resolve!: () => void
    const hydration = new Promise<void>(done => { resolve = done })
    setPluginUiContextHandler(() => hydration)
    handlePluginUiMessage({ op: 'ctx', chaId: 'c', chatId: 'b' })
    handlePluginUiMessage(click)
    expect(onSetting).not.toHaveBeenCalled()
    resolve()
    await hydration
    expect(onSetting).toHaveBeenCalledOnce()
    settings[0] = item
    handlePluginUiMessage(click)
    await Promise.resolve()
    expect(onChat).not.toHaveBeenCalled()
    chat.length = settings.length = 0
})

test('a menu cannot target another job or silently use the last selection after deletion', async () => {
    const onClick = vi.fn()
    chat.push({ id: 'run', name: 'Run', icon: '', iconType: 'none', callback: onClick })
    const click = { op: 'menu', id: 'run', menu: 'chat' }
    handlePluginUiMessage({ op: 'ctx', chaId: 'c', chatId: 'b' })
    setPluginUiCoreJobChat(() => 'a')
    const answered = beginJobCall()
    handlePluginUiMessage(click)
    await Promise.resolve()
    answered()
    expect(getPinnedPhoneIndices()).toBeNull()
    // Outside that reply's hooks a plugin still gets the chat on the screen.
    expect(getPinnedPhoneIndices(false)).toEqual({ charIdx: 0, chatIdx: 0 })
    expect(onClick).not.toHaveBeenCalled()
    expect(incoming.at(-1)?.op).toBe('menu-chat-busy')
    setPluginUiCoreJobChat(() => null)
    expect(getPinnedPhoneIndices()).toEqual({ charIdx: 0, chatIdx: 0 })
    handlePluginUiMessage(click)
    await Promise.resolve()
    expect(onClick).toHaveBeenCalledOnce()
    handlePluginUiMessage({ op: 'ctx', chaId: 'c', chatId: 'gone' })
    expect(() => getPinnedPhoneIndices()).toThrow('no longer available')
    handlePluginUiMessage({ op: 'ctx', clear: true })
    expect(getPinnedPhoneIndices()).toEqual({ charIdx: -1, chatIdx: -1 })
    chat.length = 0
})

test('a delayed display request never runs its hooks on a newly selected chat', async () => {
    const render = vi.fn(async (data: string) => data + '!')
    setPluginUiDisplayRunner(render)
    handlePluginUiMessage({ op: 'ctx', chaId: 'c', chatId: 'b' })
    handlePluginUiMessage({ op: 'display', reqId: 90, data: 'old' })
    handlePluginUiMessage({ op: 'ctx', chaId: 'c', chatId: 'a' })
    handlePluginUiMessage({ op: 'display', reqId: 91, data: 'current' })
    await vi.advanceTimersByTimeAsync(0)
    expect(render).toHaveBeenCalledExactlyOnceWith('current')
    expect(incoming.find(m => m.reqId === 90)).toMatchObject({ unchanged: true })
    expect(incoming.find(m => m.reqId === 91)).toMatchObject({ data: 'current!' })
})

test('a server menu refresh replaces only remote entries and sends current context before the click', () => {
    const local = vi.fn()
    chat.push({ id: 'local', name: 'Local', callback: local, icon: '', iconType: 'none' })
    panels.push({ id: 'panel', pluginName: 'Local', html: 'kept' })
    const update = { op: 'menus', menus: { chat: [{ id: 'remote', token: 10 }] }, panels: [{ id: 'other' }] }
    socket.receive(update)
    socket.receive(update)
    expect(chat.map(m => m.id)).toEqual(['local', 'remote'])
    selected.set(0)
    chat[1].callback()
    expect(outgoing.slice(-2)).toMatchObject([{ op: 'ctx', chatId: 'b' }, { op: 'menu', id: 'remote', menu: 'chat', token: 10 }])
    socket.receive({ op: 'menus', menus: {}, panels: [] })
    expect(panels.map(p => p.id)).toEqual(['panel'])
    expect(chat).toHaveLength(1)
    chat[0].callback()
    expect(local).toHaveBeenCalledOnce()
})

test('registered provider metadata reaches both selectors, survives a resync and is removed on unload', async () => {
    localProviderNames.set(['local'])
    const model: LLMModel = {
        id: 'pluginmodel:::server', name: 'Custom', tokenizer: LLMTokenizer.Claude,
        provider: LLMProvider.AsIs, format: LLMFormat.Plugin, flags: [LLMFlags.hasStreaming],
        parameters: ['temperature'], endpoint: 'private', keyIdentifier: 'private',
    }
    customV3ProviderMetaStore.push(model)
    providerListChanged()
    await vi.advanceTimersByTimeAsync(300)
    const snapshot = incoming.findLast(m => m.op === 'providers')!
    expect(JSON.stringify(snapshot)).not.toContain('private')
    socket.receive({ op: 'resync' })
    handlePluginUiMessage(outgoing.at(-1))
    customV3ProviderMetaStore.pop()
    socket.receive(incoming.findLast(m => m.op === 'providers')!)
    expect(get(customProviderStore)).toEqual(['local', 'server'])
    expect(getModelInfo(model.id)).toMatchObject({ name: 'Custom', flags: model.flags, tokenizer: model.tokenizer })
    expect(getModelList({ groupedByProvider: true }).find(g => g.providerName === 'Plugins')?.models).toHaveLength(1)
    expect(getModelList({ groupedByProvider: false }).filter(m => m.id === model.id)).toHaveLength(1)
    providerListChanged()
    await vi.advanceTimersByTimeAsync(300)
    socket.receive(incoming.findLast(m => m.op === 'providers')!)
    socket.receive(snapshot)
    expect(get(customProviderStore)).toEqual(['local'])
    expect(getModelList({ groupedByProvider: false }).some(m => m.id === model.id)).toBe(false)
})

test('offline chat replaces the phone screen in the same document and never leaks into a new snapshot', async () => {
    const doc = getPluginShadowDocument()
    const server = document.createElement('div')
    server.className = 'default-chat-screen'
    server.textContent = 'server answer'
    setServerChatScreen(server)
    expect(doc.body.textContent).not.toContain('server answer')
    handlePluginUiMessage({ op: 'phone-gone' })
    await vi.advanceTimersByTimeAsync(40)
    expect(getPluginShadowDocument()).toBe(doc)
    expect(doc.querySelector('.default-chat-screen')?.textContent).toBe('server answer')
    selected.set(0)
    socket.receive({ op: 'resync' })
    handlePluginUiMessage(outgoing.findLast(m => m.op === 'ctx'))
    handlePluginUiMessage(outgoing.findLast(m => m.op === 'batch'))
    incoming.length = 0
    await vi.advanceTimersByTimeAsync(40)
    expect(doc.body.textContent).not.toContain('server answer')
    expect(JSON.stringify(incoming)).not.toContain('server answer')
    setServerChatScreen(null)
})

test('reconnected message lookup uses room and message identity, and returns an empty transformation as a hit', async () => {
    selected.set(0)
    const lookup = vi.fn(async () => '')
    setPluginUiDisplayLookup(lookup)
    const result = chatDisplayLookup('c', 0)!.lookup('answer')
    await vi.advanceTimersByTimeAsync(0)
    handlePluginUiMessage(outgoing.findLast(m => m.op === 'ctx'))
    handlePluginUiMessage(outgoing.findLast(m => m.op === 'display-cache'))
    await vi.advanceTimersByTimeAsync(0)
    socket.receive(incoming.findLast(m => m.op === 'display-result')!)
    expect(await result).toBe('')
    expect(lookup).toHaveBeenCalledExactlyOnceWith({
        chaId: 'c', chatId: 'b', index: 0, messageId: 'out', swipe: 0, text: 'answer',
    }, 'answer')
    setPluginUiDisplayLookup(null)
})

test('redrawing the same message sends its text once, runs the plugins each time, and survives a core that lost it', async () => {
    selected.set(0)
    const text = 'long message '.repeat(100)
    let suffix = '?'
    const render = vi.fn(async (data: string) => data + suffix)
    setPluginUiDisplayRunner(render)
    const turn = async (deliver = (msg: any) => handlePluginUiMessage(msg)) => {
        const result = displayViaCore(text)
        await vi.advanceTimersByTimeAsync(0)
        handlePluginUiMessage(outgoing.findLast(m => m.op === 'ctx'))
        const request = outgoing.findLast(m => m.op === 'display')!
        deliver(request)
        await vi.advanceTimersByTimeAsync(0)
        const answer = incoming.findLast(m => m.op === 'display-result')!
        socket.receive(answer)
        return { result, request: JSON.stringify(request).length, answer: JSON.stringify(answer).length }
    }
    const first = await turn()
    expect(await first.result).toBe(text + '?')
    const second = await turn()
    expect(await second.result).toBe(text + '?')
    expect(first.request).toBeGreaterThan(1000)
    expect(second.request).toBeLessThan(200)
    expect(second.answer).toBeLessThan(200)
    // A plugin that answers differently this time is seen at once.
    suffix = '!'
    expect(await (await turn()).result).toBe(text + '!')
    expect(render).toHaveBeenCalledTimes(3)
    // Unchanged by the plugins: nothing to send back.
    suffix = ''
    const same = await turn()
    expect(await same.result).toBe(text)
    expect(same.answer).toBeLessThan(200)

    // The core no longer has the text: it asks, and gets it in full.
    suffix = '!'
    const sent = outgoing.length
    const lost = await turn(msg => handlePluginUiMessage({ ...msg, data: { n: 99999 } }))
    expect(incoming.findLast(m => m.op === 'display-result')).toMatchObject({ missing: true })
    const resent = outgoing.slice(sent).findLast(m => m.op === 'display')!
    expect(resent.data).toBe(text)
    handlePluginUiMessage(resent)
    await vi.advanceTimersByTimeAsync(0)
    socket.receive(incoming.findLast(m => m.op === 'display-result')!)
    expect(await lost.result).toBe(text + '!')
    setPluginUiDisplayRunner(async data => data)
})

test('redrawn messages reach the plugins in full but travel as numbers, and a core that lost them gets a new picture', async () => {
    const list = document.createElement('div')
    list.id = 'redrawn'
    document.body.append(list)
    const redraw = async (last: string) => {
        list.innerHTML = Array.from({ length: 20 }, (_, i) => `<div class="m"><p>${`message ${i} `.repeat(40)}</p><button>edit</button></div>`).join('') + `<p>${last}</p>`
        const from = outgoing.length
        await vi.advanceTimersByTimeAsync(200)
        return outgoing.slice(from).filter(m => m.op === 'batch')
    }
    const shown = () => getPluginShadowDocument().getElementById('redrawn')?.innerHTML
    const deliver = (msgs: Record<string, unknown>[]) => msgs.forEach(m => handlePluginUiMessage(JSON.parse(JSON.stringify(m))))
    const first = await redraw('one')
    deliver(first)
    expect(shown()).toBe(list.innerHTML)
    const second = await redraw('two')
    deliver(second)
    expect(shown()).toBe(list.innerHTML)
    expect(JSON.stringify(second).length).toBeLessThan(JSON.stringify(first).length / 5)

    // Two batches the core cannot read: it asks once, and is right again after.
    const asked = incoming.length
    for (const last of ['three', 'four']) {
        const lost = JSON.parse(JSON.stringify(await redraw(last)).replace(/\{"n":\d+\}/g, '{"n":999999}'))
        deliver(lost)
    }
    const requests = incoming.slice(asked).filter(m => m.op === 'resync')
    expect(requests).toHaveLength(1)
    const from = outgoing.length
    socket.receive(requests[0])
    deliver(outgoing.slice(from).filter(m => m.op === 'batch' || m.op === 'ctx'))
    expect(shown()).toBe(list.innerHTML)
    deliver(await redraw('five'))
    expect(shown()).toBe(list.innerHTML)
    list.remove()
    await vi.advanceTimersByTimeAsync(200)
})

test('a streaming reply is passed through until it is complete, then drawn by the page', async () => {
    selected.set(0)
    const { DBState } = await import('../stores.svelte')
    const chat = DBState.db.characters[0].chats[0]
    chat.isStreaming = true
    expect(await chatDisplayLookup('c', 0)!.lookup('answer')).toBe('answer')
    chat.streamComplete = true
    expect(chatDisplayLookup('c', 0)).toBeUndefined()
    delete chat.isStreaming
    delete chat.streamComplete
})

test('only a modal dialog enters the top layer, and cancellation goes back to the plugin', async () => {
    const frame = 'dialogs'
    const deliver = (batch: object, modals?: string[]) => socket.receive({
        op: 'frame', frame, json: JSON.stringify({ kind: 'batch', batch, modals }),
    })
    socket.receive({ op: 'frame-open', frame })
    const iframe = document.querySelector('iframe')!
    await vi.advanceTimersByTimeAsync(0)
    iframe.dispatchEvent(new Event('load'))
    const doc = iframe.contentDocument!
    try {
        deliver({ seq: 1, ack: 0, snap: true, ch: [{ i: 'body', c: [
            { i: 'plain', n: 'dialog', a: { open: '' } },
            { i: 'modal', n: 'dialog' },
        ] }] }, [])
        const [plain, modal] = Array.from(doc.querySelectorAll('dialog'))
        let inTopLayer = false
        modal.matches = (s: string) => s === ':modal' && inTopLayer
        modal.showModal = vi.fn(() => { inTopLayer = true; modal.open = true })
        modal.close = vi.fn(() => { inTopLayer = false; modal.open = false })
        deliver({ seq: 2, ack: 0, at: [{ i: 'modal', a: { open: '' } }] }, ['modal'])
        deliver({ seq: 3, ack: 0 }, ['modal'])
        expect(modal.showModal).toHaveBeenCalledTimes(1)
        const cancel = new Event('cancel', { cancelable: true })
        modal.dispatchEvent(cancel)
        expect(cancel.defaultPrevented).toBe(true)
        expect(outgoing.at(-1)).toMatchObject({ op: 'fev', frame, target: 'modal', evType: 'cancel' })
        expect(modal.open).toBe(true)
        deliver({ seq: 4, ack: 0, at: [{ i: 'modal', a: { open: null } }] }, [])
        expect(modal.close).toHaveBeenCalledTimes(1)
        expect(plain.open).toBe(true)
    } finally {
        socket.receive({ op: 'frame-close', frame })
    }
})

test('a file picker belongs to its frame and late native results cannot reach a reopened window', async () => {
    const frame = 'file:dialog'
    const pick = (reqId: number) => socket.receive({ op: 'frame', frame, json: JSON.stringify({ kind: 'pick-file', reqId }) })
    const close = () => socket.receive({ op: 'frame-close', frame })
    const open = () => socket.receive({ op: 'frame-open', frame })
    const activation = vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('iPhone')
    let native!: HTMLInputElement
    const click = vi.spyOn(HTMLInputElement.prototype, 'click').mockImplementation(function (this: HTMLInputElement) {
        native = this
    })
    const picks = () => outgoing.filter(m => m.frame === frame && String(m.op).startsWith('file-pick'))
    try {
        open()
        pick(1)
        document.querySelector<HTMLButtonElement>('#pui-file-sheet button')!.click()
        socket.receive({ op: 'frame-open', frame: 'other' })
        socket.receive({ op: 'frame-close', frame: 'other' })
        expect(document.getElementById('pui-file-sheet')).not.toBeNull()
        close()
        expect(document.getElementById('pui-file-sheet')).toBeNull()
        open()
        pick(1)
        native.dispatchEvent(new Event('cancel'))
        expect(picks()).toEqual([])
        document.querySelector<HTMLButtonElement>('#pui-file-sheet button:last-child')!.click()
        expect(picks()).toMatchObject([{ op: 'file-pick', reqId: 1, files: null }])
        pick(2)
        document.querySelector<HTMLButtonElement>('#pui-file-sheet button')!.click()
        let resume!: (data: ArrayBuffer) => void
        const pending = new Promise<ArrayBuffer>(resolve => { resume = resolve })
        Object.defineProperty(native, 'files', { value: [{ size: 4, slice: () => ({ arrayBuffer: () => pending }) }] })
        native.dispatchEvent(new Event('change'))
        expect(picks().at(-1)?.op).toBe('file-pick-start')
        close()
        open()
        resume(new ArrayBuffer(4))
        await vi.advanceTimersByTimeAsync(0)
        expect(picks().map(m => m.op)).toEqual(['file-pick', 'file-pick-start'])
    } finally {
        close()
        click.mockRestore()
        activation.mockRestore()
    }
})

test('files dropped on a plugin window go to the plugin with the place they landed', async () => {
    const frame = 'drop'
    socket.receive({ op: 'frame-open', frame })
    const iframe = document.querySelector('iframe')!
    await vi.advanceTimersByTimeAsync(0)
    iframe.dispatchEvent(new Event('load'))
    socket.receive({ op: 'frame', frame, json: JSON.stringify({ kind: 'batch', batch: { seq: 1, ack: 0, snap: true, ch: [{ i: 'body', c: [
        { i: 'zone', n: 'div', a: { id: 'zone' } },
    ] }] } }) })
    const zone = iframe.contentDocument!.getElementById('zone')!
    const file = { name: 'a.risum', type: '', size: 3, lastModified: 5, slice: () => ({ arrayBuffer: async () => new Uint8Array([1, 2, 3]).buffer }) }
    const item = (f: object, isDirectory = false) => ({ kind: 'file', type: '', getAsFile: () => f, webkitGetAsEntry: () => ({ isDirectory }) })
    const drag = (type: string, types = ['Files'], items: object[] = [item(file)]) => {
        const e = new Event(type, { bubbles: true, cancelable: true, composed: true })
        Object.defineProperty(e, 'dataTransfer', { value: { types, items, dropEffect: 'none' } })
        zone.dispatchEvent(e)
        return e
    }
    const start = outgoing.length
    const sent = () => outgoing.slice(start).filter(m => m.frame === frame).map(m => m.op === 'fev' ? m.evType : m.op)
    try {
        expect(drag('dragover', ['text/plain']).defaultPrevented).toBe(false)
        // Something of the window itself: the plugin gets each step.
        drag('dragstart', [], [])
        expect(drag('drop').defaultPrevented).toBe(true)
        drag('dragend')
        expect(sent()).toEqual(['dragstart', 'drop', 'dragend'])
        outgoing.length = start

        drag('dragenter')
        expect(drag('dragover').defaultPrevented).toBe(true)
        expect(drag('dragover').defaultPrevented).toBe(true)
        expect(drag('drop').defaultPrevented).toBe(true)
        await vi.advanceTimersByTimeAsync(0)
        expect(sent()).toEqual(['dragenter', 'dragover', 'file-pick-start', 'file-pick-chunk', 'file-pick-end'])
        const [first, chunk, end] = outgoing.slice(-3)
        expect(first).toMatchObject({ files: [{ name: 'a.risum', size: 3 }] })
        expect(chunk).toMatchObject({ reqId: first.reqId, file: 0, data: btoa('\x01\x02\x03') })
        expect(end).toMatchObject({ reqId: first.reqId, drop: { target: 'zone' } })

        // Nothing to send: only the hover is taken back.
        drag('drop', ['Files'], [item(file, true)])
        drag('drop', ['Files'], [item({ ...file, size: 600 * 1024 * 1024 })])
        await vi.advanceTimersByTimeAsync(0)
        expect(sent().slice(5)).toEqual(['dragleave', 'dragleave'])
    } finally {
        socket.receive({ op: 'frame-close', frame })
    }
})

test('frame form submit, label-child checkbox, key modifiers, touch flush, and download scheme guard work safely', async () => {
    const frame = 'controls'
    const deliver = (data: object) => socket.receive({ op: 'frame', frame, json: JSON.stringify(data) })
    socket.receive({ op: 'frame-open', frame })
    const iframe = document.querySelector('iframe')!
    await vi.advanceTimersByTimeAsync(0)
    iframe.dispatchEvent(new Event('load'))
    deliver({
        kind: 'batch',
        batch: {
            seq: 1, ack: 0, snap: true,
            ch: [{
                i: 'body',
                c: [{
                    i: 'f1', n: 'form',
                    c: [
                        { i: 'in1', n: 'input', a: { type: 'text' } },
                        { i: 'lbl1', n: 'label', c: [
                            { i: 'cb1', n: 'input', a: { type: 'checkbox' } },
                            { i: 'sp1', n: 'span', c: [{ i: 't1', n: '#text', t: 'Toggle' }] },
                        ] },
                        { i: 'sub1', n: 'button', a: { type: 'submit' } },
                    ],
                }],
            }],
        },
    })
    const doc = iframe.contentDocument!
    outgoing.length = 0

    // Clicking a span inside <label> forwards ONLY the checkbox click (no double-toggle).
    const span = doc.querySelector('span')!
    const cb = doc.querySelector('input[type="checkbox"]') as HTMLInputElement
    span.click()
    const clicks = outgoing.filter(m => m.op === 'fev' && m.evType === 'click')
    expect(clicks).toHaveLength(1)
    expect(clicks[0]).toMatchObject({ target: 'cb1' })

    // Even when focused, checkbox reflects server-authoritative props sync.
    cb.focus()
    deliver({ kind: 'props', props: { cb1: '0' } })
    expect(cb.checked).toBe(false)

    // Form submit event is forwarded with preventDefault() so the iframe never navigates.
    const form = doc.querySelector('form')!
    const submitEv = new Event('submit', { bubbles: true, cancelable: true })
    form.dispatchEvent(submitEv)
    expect(submitEv.defaultPrevented).toBe(true)
    expect(outgoing.findLast(m => m.op === 'fev' && m.evType === 'submit')).toMatchObject({ target: 'f1' })

    // The local IME consumes intermediate keystrokes, including Enter.
    const textInput = doc.querySelector('input[type="text"]') as HTMLInputElement
    textInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Process', repeat: true, isComposing: true, bubbles: true }))
    expect(outgoing.some(m => m.op === 'fev' && m.key === 'Process')).toBe(false)

    // Queued mousemove during a drag is flushed immediately before mouseup.
    outgoing.length = 0
    form.dispatchEvent(new MouseEvent('mousedown', { clientX: 10, clientY: 30, buttons: 1, bubbles: true }))
    form.dispatchEvent(new MouseEvent('mousemove', { clientX: 12, clientY: 34, buttons: 1, bubbles: true }))
    form.dispatchEvent(new MouseEvent('mouseup', { clientX: 12, clientY: 34, bubbles: true }))
    expect(outgoing.filter(m => m.op === 'fev').map(m => m.evType)).toEqual(['mousedown', 'mousemove', 'mouseup'])

    // Download guard blocks javascript: URLs and permits safe data: URLs.
    downloadSpy.mockClear()
    deliver({ kind: 'download', name: 'bad.txt', url: 'javascript:alert(1)' })
    await vi.advanceTimersByTimeAsync(10)
    expect(downloadSpy).not.toHaveBeenCalled()
    deliver({ kind: 'download', name: 'ok.txt', url: 'data:text/plain;base64,aGk=' })
    await vi.advanceTimersByTimeAsync(10)
    expect(downloadSpy).toHaveBeenCalledOnce()

    socket.receive({ op: 'frame-close', frame })
})

test('mirrored frame keeps sandbox without allow-forms and forwards click detail and input length validity', async () => {
    const frame = 'submit-meta'
    const deliver = (data: object) => socket.receive({ op: 'frame', frame, json: JSON.stringify(data) })
    socket.receive({ op: 'frame-open', frame })
    const iframe = document.querySelector('iframe')!
    expect(iframe.getAttribute('sandbox')).toBe('allow-same-origin')
    await vi.advanceTimersByTimeAsync(0)
    iframe.dispatchEvent(new Event('load'))
    deliver({
        kind: 'batch',
        batch: {
            seq: 1, ack: 0, snap: true,
            ch: [{
                i: 'body',
                c: [{
                    i: 'f1', n: 'form',
                    c: [
                        { i: 'in1', n: 'input', a: { type: 'text', minlength: '4' } },
                        { i: 'sub1', n: 'button', a: { type: 'submit' } },
                    ],
                }],
            }],
        },
    })
    const doc = iframe.contentDocument!
    const input = doc.querySelector('input') as HTMLInputElement
    const button = doc.querySelector('button') as HTMLButtonElement
    outgoing.length = 0

    // Forward mouse click detail=1 and keyboard/Enter-synthesized click detail=0.
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 1 }))
    button.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, detail: 0 }))
    expect(outgoing.filter(m => m.op === 'fev' && m.evType === 'click')).toMatchObject([
        { target: 'sub1', detail: 1 },
        { target: 'sub1', detail: 0 },
    ])

    // Forward mirrored user-edited tooShort/tooLong flags on input/change and omit when valid.
    outgoing.length = 0
    let fakeValidity = { tooShort: true, tooLong: false }
    Object.defineProperty(input, 'validity', { configurable: true, get: () => fakeValidity })
    input.value = 'ab'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    input.dispatchEvent(new Event('change', { bubbles: true }))
    fakeValidity = { tooShort: false, tooLong: true }
    input.value = 'abcde'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await vi.advanceTimersByTimeAsync(260)
    fakeValidity = { tooShort: false, tooLong: false }
    input.value = 'abcd'
    input.dispatchEvent(new Event('input', { bubbles: true }))
    await vi.advanceTimersByTimeAsync(260)

    const edits = outgoing.filter(m => m.op === 'fev' && (m.evType === 'input' || m.evType === 'change'))
    expect(edits).toMatchObject([
        { target: 'in1', evType: 'input', value: 'ab', tooShort: true },
        { target: 'in1', evType: 'change', value: 'ab', tooShort: true },
        { target: 'in1', evType: 'input', value: 'abcde', tooLong: true },
        { target: 'in1', evType: 'input', value: 'abcd' },
    ])
    expect(edits[3]).not.toHaveProperty('tooShort')
    expect(edits[3]).not.toHaveProperty('tooLong')

    socket.receive({ op: 'frame-close', frame })
})

test('editDisplay timeout falls back to raw text and triggers a display-only redraw upon reconnect', async () => {
    const before = get(displayRecovered)
    const reloads = get(reloadGui)
    const pending = displayViaCore('raw text')
    // Exceed 8s display timeout without core answering.
    await vi.advanceTimersByTimeAsync(8500)
    expect(await pending).toBe('raw text')
    socket.receive({ op: 'resync' })
    expect(get(displayRecovered)).toBe(before + 1)
    // A second resync without another miss does not needlessly redraw.
    socket.receive({ op: 'resync' })
    expect(get(displayRecovered)).toBe(before + 1)
    // The reload counter would blank every message first.
    expect(get(reloadGui)).toBe(reloads)
})

test('a page whose connection another one took draws raw text at once, and again when it is back', async () => {
    const before = get(displayRecovered)
    const old = socket
    old.readyState = 3
    const waiting = displayViaCore('already waiting')
    old.dispatchEvent(Object.assign(new Event('close'), { code: 4010 }))
    expect(await waiting).toBe('already waiting')
    expect(await displayViaCore('raw text')).toBe('raw text')
    expect(get(displayRecovered)).toBe(before)

    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(0)
    expect(socket).not.toBe(old)
    socket.dispatchEvent(new Event('open'))
    expect(get(displayRecovered)).toBe(before + 1)
})

test('a message lookup without a connection reports no picture, so the page draws it, and only the first one waits', async () => {
    selected.set(0)
    const old = socket
    old.readyState = 3
    const fetchMock = vi.mocked(fetch)
    fetchMock.mockImplementation(() => new Promise(() => {}))
    old.dispatchEvent(new Event('close'))
    const lookup = chatDisplayLookup('c', 0)!.lookup('answer')
    await vi.advanceTimersByTimeAsync(3000)
    expect(await lookup).toBeNull()
    let plugins: string | undefined
    void displayViaCore('answer').then(text => { plugins = text })
    await vi.advanceTimersByTimeAsync(0)
    expect(plugins).toBe('answer')
})

test('a ticket request that is never answered is given up and asked again', async () => {
    const before = get(displayRecovered)
    const old = socket
    const fetchMock = vi.mocked(fetch)
    const asked = fetchMock.mock.calls.length
    fetchMock.mockImplementation(async () => Response.json({ ticket: 'test', enabled: true }))
    await vi.advanceTimersByTimeAsync(12_000)
    expect(fetchMock.mock.calls.length).toBe(asked + 1)
    expect(socket).not.toBe(old)
    socket.dispatchEvent(new Event('open'))
    expect(get(displayRecovered)).toBe(before + 1)
})

test('a socket that never opens is replaced', async () => {
    const connected = socket
    connected.readyState = 3
    connected.dispatchEvent(new Event('close'))
    await vi.advanceTimersByTimeAsync(2000)
    const stuck = socket
    expect(stuck).not.toBe(connected)
    stuck.readyState = 0
    await vi.advanceTimersByTimeAsync(13_000)
    expect(socket).not.toBe(stuck)
    expect(stuck.readyState).toBe(3)
    // Late news from the abandoned one changes nothing.
    const next = socket
    stuck.dispatchEvent(new Event('close'))
    next.dispatchEvent(new Event('open'))
    await vi.advanceTimersByTimeAsync(5000)
    expect(socket).toBe(next)
})

test('a connection that died silently is noticed, one that answers is kept', async () => {
    const live = socket
    outgoing.length = 0
    const pinged = () => outgoing.some(msg => msg.op === 'ping')
    for (let s = 0; s < 60 && !pinged(); s++) await vi.advanceTimersByTimeAsync(1000)
    expect(outgoing.filter(msg => msg.op === 'ping')).toHaveLength(1)
    live.receive({ op: 'ping' })
    await vi.advanceTimersByTimeAsync(10_000)
    expect(socket).toBe(live)

    await vi.advanceTimersByTimeAsync(20_000)
    window.dispatchEvent(new Event('focus'))
    await vi.advanceTimersByTimeAsync(3000)
    expect(socket).not.toBe(live)
    socket.dispatchEvent(new Event('open'))
})
