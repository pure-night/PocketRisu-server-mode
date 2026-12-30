import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { startCoreRunner, type CoreRunnerHandle } from './coreRunner'
import { beginPluginWork } from '../plugins/apiV3/pluginWork'
import { isChatSaveBlockedByCore } from '../storage/chatStorage'
import { get } from 'svelte/store'
import { selectedCharID, createSimpleCharacter } from '../stores.svelte'
import { ParseMarkdown } from '../parser/parser.svelte'
import { getCurrentCharacter, loadTogglesFromChat } from '../storage/database.svelte'
import { activeChatWriter } from './activeChat'
import type { DisplayTarget } from './chatDisplay.svelte'
import { addBadge, appendText, endStatus, markPhase, requestStatuses, startStatus } from '../status/requestStatus'

const mocks = vi.hoisted(() => ({
    generate: vi.fn(),
    requestChatData: vi.fn(),
    save: vi.fn(),
    fetchChat: vi.fn(),
    reload: vi.fn(),
    flush: vi.fn(),
    trackChatForSave: vi.fn(),
    requestImmediateSave: vi.fn(),
    translate: vi.fn(),
    translateHTML: vi.fn(async (html: string, ..._rest: unknown[]) => html),
    setCoreTtsHandlers: vi.fn((_handler?: unknown, _onError?: unknown, _canDispatch?: () => boolean) => () => {}),
    edits: new Set<(text: string) => string | Promise<string>>(),
    display: new Set<(text: string) => string | Promise<string>>(),
    output: new Set<() => void>(),
    displayModules: [] as { id: string, regex: { out: string }[] }[],
    screen: vi.fn(),
    lookup: vi.fn(),
    lua: vi.fn((_char: unknown, _mode: string, text: string, _meta: { index: number }) => text),
}))

const db = $state({
    useSayNothing: true,
    useAutoSuggestions: false,
    autoSuggestPrompt: '',
    autoSuggestPrefix: '',
    autoSuggestClean: true,
    subModel: 'gpt4',
    autoTranslate: false,
    translator: 'ko',
    translatorType: 'llm',
    autoTranslateCachedOnly: false,
    translateBeforeHTMLFormatting: false,
    legacyTranslation: false,
    characters: [{
        chaId: 'char', chatPage: 0, type: 'character', name: 'Alice',
        chats: [{ id: 'chat', message: [] as { role: string, data: string, chatId?: string }[], suggestMessages: [] as string[] | undefined, _placeholder: true } as {
            id: string,
            message: { role: string, data: string, chatId?: string }[],
            suggestMessages?: string[],
            _placeholder: boolean,
        }],
    }],
})
vi.mock('../storage/database.svelte', () => ({
    getDatabase: () => db, loadTogglesFromChat: vi.fn(), isChatStub: () => false,
    getCurrentCharacter: () => db.characters[0],
    getCurrentChat: () => db.characters[0].chats[db.characters[0].chatPage],
}))
vi.mock('../stores.svelte', async () => {
    const { writable } = await import('svelte/store')
    return {
        DBState: { get db() { return db } },
        selIdState: { selId: undefined },
        createSimpleCharacter: () => ({ type: 'simple', chaId: 'char', customscript: [] }),
        CharEmotion: writable({}),
        ReloadChatPointer: writable(0), ReloadGUIPointer: writable(0), selectedCharID: writable(-1),
    }
})
vi.mock('../translator/translator', () => ({
    translate: mocks.translate,
    translateHTML: mocks.translateHTML,
}))
vi.mock('../process/tts', () => ({
    setCoreTtsHandlers: mocks.setCoreTtsHandlers,
}))
vi.mock('../globalApi.svelte', () => ({
    applyPendingRemoteDbEvents: vi.fn(),
    flushSaves: mocks.flush,
    trackChatForSave: mocks.trackChatForSave,
    requestImmediateSave: mocks.requestImmediateSave,
    aiWatermarkingLawApplies: () => false,
    prefetchAssetManifests: vi.fn(),
    forageStorage: { realStorage: { saveChatContentDelta: mocks.save, fetchChatContentDelta: mocks.fetchChat } },
}))
vi.mock('../process/index.svelte', () => ({
    sendChat: mocks.generate, previewBody: '{"model":"example"}', previewFormated: [{ role: 'user', content: 'saved' }],
}))
vi.mock('../process/request/request', () => ({ requestChatData: mocks.requestChatData }))
vi.mock('../process/request/pendingSends', () => ({ clearPendingSend: vi.fn() }))
vi.mock('../process/triggers', () => ({ runTrigger: vi.fn() }))
vi.mock('../process/scriptings', () => ({ runLuaEditTrigger: mocks.lua }))
vi.mock('../cbs', () => ({}))
vi.mock('../process/files/inlays', () => ({}))
vi.mock('../model/modellist', () => ({}))
vi.mock('../process/infunctions', () => ({}))
vi.mock('../parser/chatVar.svelte', () => ({}))
vi.mock('../parser/assetListHydration', () => ({ hydrateAssetListsForCbs: vi.fn() }))
vi.mock('../process/modules', () => ({ getModuleRegexScripts: () => [], getModuleAssets: () => [], getModules: () => mocks.displayModules }))
vi.mock('../process/memory/hypamemory', () => ({}))
vi.mock('../alert', () => ({}))
vi.mock('../../lang', () => ({}))
vi.mock('../util', () => ({
    replaceAsync: async (data: string) => data,
    getUserName: () => 'User',
    replacePlaceholders: (s: string) => s,
}))
vi.mock('../plugins/plugins.svelte', () => ({ pluginV2: { editinput: mocks.edits, editdisplay: mocks.display, chatOutput: mocks.output, replacerafterRequest: new Set(), editoutput: new Set() }, loadPlugins: mocks.reload }))
vi.mock('../plugins/pluginStorageStore', () => ({
    invalidateKeys: vi.fn(), keyFromKvKey: (key: string) => key,
    needsCorePluginReload: (keys: string[]) => keys.includes('settings'), refreshIndex: vi.fn(),
}))
vi.mock('../plugins/apiV3/v3.svelte', () => ({
    setCorePermissionRelay: vi.fn(), getActiveCorePermissionRequests: () => [],
    needsPluginPermissionReload: async () => false, invalidatePluginPermissionCache: vi.fn(),
}))
vi.mock('./pluginUiCore', () => ({
    handlePluginUiMessage: vi.fn(),
    setPluginUiSender: vi.fn(), setPluginUiContextHandler: vi.fn(), setCoreCallHandler: vi.fn(), callPage: vi.fn(),
    setPluginUiCoreJobChat: vi.fn(), resumeDeferredDisplay: vi.fn(), setPluginUiDisplayRunner: vi.fn(),
    setPluginUiDisplayLookup: mocks.lookup, setServerChatScreen: mocks.screen,
}))

class TestSocket extends EventTarget {
    static OPEN = 1
    readyState = 1
    constructor() {
        super()
        socket = this
    }
    send(data: string) {
        frames.push(JSON.parse(data))
    }
    close() {
        if (this.readyState === 3) return
        this.readyState = 3
        this.dispatchEvent(new Event('close'))
    }
    receive(data: object) {
        this.dispatchEvent(new MessageEvent('message', { data: JSON.stringify(data) }))
    }
}

let socket: TestSocket
let runner: CoreRunnerHandle
const frames: {
    type: string, state?: string, error?: string, jobId?: string,
    generated?: boolean, elapsedMs?: number, character?: string,
    suggestError?: string,
    progress?: Record<string, unknown>,
    failures?: Array<{ index: number, stage: string, error: string }>,
    entry?: Record<string, unknown>, removed?: string,
}[] = []
const send = { type: 'send', mode: 'send', jobId: 'job', chaId: 'char', chatId: 'chat', text: 'hello' }
const ended = () => frames.find(f => f.type === 'job' && f.state !== 'started')
beforeEach(() => {
    mocks.displayModules.length = 0
    vi.resetAllMocks()
    mocks.edits.clear()
    mocks.display.clear()
    mocks.output.clear()
    db.useSayNothing = true
    db.useAutoSuggestions = false
    db.autoSuggestPrompt = ''
    db.autoSuggestPrefix = ''
    db.autoSuggestClean = true
    db.subModel = 'gpt4'
    db.autoTranslate = false
    mocks.setCoreTtsHandlers.mockImplementation(() => () => {})
    mocks.translateHTML.mockImplementation(async (html: string) => html)
    selectedCharID.set(-1)
    db.characters[0].chats.length = 1
    Object.assign(db.characters[0], { customscript: [], chatPage: 0 })
    frames.length = 0
    db.characters[0].chats[0] = { id: 'chat', _placeholder: true, message: [], suggestMessages: [] }
    mocks.fetchChat.mockResolvedValue({ chat: { id: 'chat', message: [] }, deltaBase: null })
    mocks.flush.mockResolvedValue(true)
    mocks.save.mockResolvedValue('ok')
    vi.stubGlobal('WebSocket', TestSocket)
    runner = startCoreRunner({ coreKey: 'test' })
    socket.receive({ type: 'hello_ack', jobs: [], serverDisplay: true })
})
afterEach(() => {
    runner.stop()
    vi.unstubAllGlobals()
})

test('navigation writes only changes in order, including Home, never an initial boot reset', async () => {
    let release!: () => void
    const write = vi.fn().mockReturnValueOnce(new Promise<void>(resolve => { release = resolve }))
    const remember = activeChatWriter(write)
    await remember(null)
    const target = { chaId: 'char', chatId: 'second' }
    void remember(target)
    void remember({ ...target })
    const saved = remember(null)
    await Promise.resolve()
    expect(write).toHaveBeenCalledExactlyOnceWith(target)
    release()
    await saved
    expect(write.mock.calls).toEqual([[target], [null]])
})

test('an unsuccessful navigation can be retried without rewriting the boot selection', async () => {
    const write = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(undefined)
    const onError = vi.fn()
    const remember = activeChatWriter(write, onError)
    await remember({ chaId: 'char', chatId: 'chat' })
    await remember(null)
    expect(onError).toHaveBeenCalledOnce()
    await remember(null)
    await remember(null)
    expect(write.mock.calls).toEqual([[null], [null]])
})

test('idle selection follows room IDs, not array position, and never replaces an in-flight job', async () => {
    const char = db.characters[0]
    char.chats.push({ id: 'second', message: [], _placeholder: false })
    const select = (chatId: string | null) => socket.receive({ type: 'active-chat', target: chatId && { chaId: 'char', chatId } })
    select('second')
    await vi.waitFor(() => expect(char.chatPage).toBe(1))
    let finish!: (value: boolean) => void
    mocks.generate.mockImplementation(() => new Promise<boolean>(resolve => { finish = resolve }))
    socket.receive(send)
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalledOnce())
    select('chat')
    select('second')
    expect(char.chatPage).toBe(0)
    finish(true)
    await vi.waitFor(() => expect(char.chatPage).toBe(1))
    expect(get(selectedCharID)).toBe(0)
    select(null)
    await vi.waitFor(() => expect(get(selectedCharID)).toBe(-1))
    select('deleted')
    await Promise.resolve()
    expect(get(selectedCharID)).toBe(-1)
})

test('the open chat keeps its current toggles; only another room loads its bound ones, and back', async () => {
    const char = db.characters[0]
    const room = (id: string) => ({ id, message: [], _placeholder: false })
    char.chats = [room('chat'), room('second')]
    mocks.fetchChat.mockImplementation(async (_chaId: string, _index: number, id: string) => ({ chat: room(id), deltaBase: null }))
    mocks.generate.mockResolvedValue(true)
    const loaded = () => vi.mocked(loadTogglesFromChat).mock.calls.map(([chat]) => chat.id)
    const run = async (jobId: string, chatId: string) => {
        socket.receive({ ...send, jobId, chatId })
        await vi.waitFor(() => expect(frames.find(f => f.jobId === jobId && f.type === 'job' && f.state !== 'started')?.state).toBe('done'))
    }
    socket.receive({ type: 'active-chat', target: { chaId: 'char', chatId: 'chat' } })
    await vi.waitFor(() => expect(get(selectedCharID)).toBe(0))
    await run('open', 'chat')
    await run('again', 'chat')
    expect(loaded()).toEqual([])
    await run('other', 'second')
    await vi.waitFor(() => expect(char.chatPage).toBe(0))
    expect(loaded()).toEqual(['second', 'chat'])
    await run('after', 'chat')
    expect(loaded()).toEqual(['second', 'chat'])
})

test('a room moved during hydration is restored by ID, without overwriting the newly inserted room', async () => {
    const char = db.characters[0]
    let resume!: FrameRequestCallback
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => { resume = callback })
    socket.receive({ type: 'active-chat', target: { chaId: 'char', chatId: 'chat' } })
    await vi.waitFor(() => expect(resume).toBeTypeOf('function'))
    char.chats.unshift({ id: 'inserted', message: [], _placeholder: false })
    resume(0)
    await vi.waitFor(() => expect(get(selectedCharID)).toBe(0))
    expect(char.chats.map(c => c.id)).toEqual(['inserted', 'chat'])
    expect(char.chatPage).toBe(1)
})

test.each([true, false])('preserves idle edits before rehydrating (flush succeeds: %s)', async ok => {
    const saved = { id: 'chat', message: [{ role: 'char', data: 'old', chatId: 'before' }], scriptstate: { flag: 'old' } }
    mocks.fetchChat.mockImplementation(async () => ({ chat: structuredClone(saved), deltaBase: null }))
    socket.receive({ type: 'active-chat', target: { chaId: 'char', chatId: 'chat' } })
    await vi.waitFor(() => expect(get(selectedCharID)).toBe(0))
    const char = db.characters[0]
    const edited = { ...char.chats[0], message: [{ role: 'char', data: 'corrected', chatId: 'before' }], scriptstate: { flag: 'new' } }
    char.chats[0] = edited
    mocks.flush.mockImplementationOnce(async () => {
        if (ok) Object.assign(saved, structuredClone(edited))
        return ok
    })
    mocks.generate.mockResolvedValue(true)
    socket.receive(send)
    await vi.waitFor(() => expect(ended()?.state).toBe(ok ? 'done' : 'error'))
    expect(mocks.fetchChat).toHaveBeenCalledTimes(ok ? 2 : 1)
    expect(mocks.generate).toHaveBeenCalledTimes(ok ? 1 : 0)
    expect(char.chats[0].message[0].data).toBe('corrected')
    expect(char.chats[0]).toMatchObject({ scriptstate: { flag: 'new' } })
    if (ok) expect(mocks.save.mock.calls.at(-1)![3].scriptstate.flag).toBe('new')
})

test('display failure keeps the reply and runs translation and suggestions without retrying the hook', async () => {
    db.autoTranslate = true
    db.useAutoSuggestions = true
    const hook = vi.fn(() => { throw new Error('display failed') })
    mocks.display.add(hook)
    mocks.requestChatData.mockResolvedValueOnce({ type: 'success', result: '- One\n- Two' })
    mocks.generate.mockImplementation(async (_idx, options) => {
        db.characters[0].chats[0].message.push({ role: 'char', data: 'answer', chatId: 'reply' })
        options.onOutputMessage('reply')
        return true
    })
    socket.receive(send)
    await vi.waitFor(() => expect(ended()).toMatchObject({ state: 'done', displayError: 'display failed' }))
    expect(hook).toHaveBeenCalledOnce()
    expect(mocks.translateHTML).toHaveBeenCalledOnce()
    expect(mocks.requestChatData).toHaveBeenCalledOnce()
    expect(mocks.save.mock.calls.at(-1)![3].suggestMessages).toEqual(['One', 'Two'])
})

test('a confirmed reply runs the real display pipeline once without a phone, with the original index and separate saved text', async () => {
    const target = { chaId: 'char', chatId: 'chat' }
    socket.receive({ type: 'active-chat', target })
    mocks.lua.mockImplementation((_char, mode, text, meta) => mode === 'editdisplay' ? `${text}:${meta.index}` : text)
    mocks.displayModules.push({ id: 'same', regex: [{ out: 'original' }] })
    const hook = vi.fn((value: string) => `**${value}**`)
    mocks.display.add(hook)
    mocks.generate.mockImplementation(async (_idx, options) => {
        db.characters[0].chats[0].message.push({ role: 'char', data: 'answer', chatId: 'reply' })
        options.onOutputMessage('reply')
        options.onOutputMessage('reply')
        return true
    })
    socket.receive(send)
    await vi.waitFor(() => expect(ended()?.state).toBe('done'))
    const screen: HTMLElement = mocks.screen.mock.calls.at(-1)![0]
    expect(screen.querySelector('[data-chat-id="reply"] strong')?.textContent).toBe('answer:1')
    expect(screen.querySelector('textarea')).toBeNull()
    expect(mocks.save.mock.calls.at(-1)![3].message.at(-1).data).toBe('answer')
    const lookup: (key: DisplayTarget, input: string) => Promise<string | null> = mocks.lookup.mock.calls[0][0]
    const key = { ...target, messageId: 'reply', index: 1, swipe: 0, text: 'answer' }
    const parsed = await ParseMarkdown('answer', createSimpleCharacter(getCurrentCharacter()), 'notrim', 1,
        { firstmsg: false, chatRole: 'char' }, { lookup: input => lookup(key, input) })
    expect(parsed).toContain('<strong>answer:1</strong>')
    expect(hook).toHaveBeenCalledExactlyOnceWith('answer:1')
    expect(await lookup({ ...key, chatId: 'another' }, 'answer')).toBeNull()
    expect(await lookup({ ...key, swipe: 1 }, 'answer')).toBeNull()
    Object.assign(db.characters[0], { customscript: [{ type: 'editdisplay', in: 'answer', out: 'new' }] })
    expect(await lookup(key, 'answer')).toBeNull()
    Object.assign(db.characters[0], { customscript: [] })
    expect(await lookup(key, 'answer')).not.toBeNull()
    mocks.displayModules[0] = { id: 'same', regex: [{ out: 'replaced' }] }
    expect(await lookup(key, 'answer')).toBeNull()
    mocks.displayModules[0].regex[0].out = 'original'
    expect(await lookup(key, 'answer')).not.toBeNull()
    expect(hook).toHaveBeenCalledOnce()
    db.characters[0].chats[0].message[1].data = 'edited'
    expect(await lookup(key, 'answer')).toBeNull()
})

test('a reconnect during display joins the saved reply; display edits persist without rerunning hooks', async () => {
    let finish!: () => void
    const hook = vi.fn(async () => {
        await new Promise<void>(resolve => { finish = resolve })
        Object.assign(db.characters[0].chats[0], { note: 'edited by display' })
        return 'done rendering'
    })
    mocks.display.add(hook)
    mocks.generate.mockImplementation(async (_idx, options) => {
        db.characters[0].chats[0].message.push({ role: 'char', data: 'answer', chatId: 'reply' })
        options.onOutputMessage('reply')
        return true
    })
    socket.receive(send)
    await vi.waitFor(() => expect(hook).toHaveBeenCalledOnce())
    expect(mocks.save.mock.calls.at(-1)![3].message.at(-1).data).toBe('answer')
    expect(ended()).toBeUndefined()
    const lookup = mocks.lookup.mock.calls[0][0]
    const result = lookup({ chaId: 'char', chatId: 'chat', messageId: 'reply', index: 1, swipe: 0, text: 'answer' }, 'answer')
    finish()
    expect(await result).toBe('done rendering')
    await vi.waitFor(() => expect(ended()?.state).toBe('done'))
    expect(hook).toHaveBeenCalledOnce()
    expect(mocks.save.mock.calls.at(-1)![3].note).toBe('edited by display')
})

test('the finished text is marked complete while plugins still work on it, and again once they change it', async () => {
    const streams = () => frames.filter(f => f.type === 'stream') as unknown as { text: string, complete?: boolean }[]
    let next!: () => void
    const step = () => new Promise<void>(resolve => { next = resolve })
    mocks.generate.mockImplementation(async (_idx, options) => {
        const chat = db.characters[0].chats[0] as any
        chat.message.push({ role: 'char', data: 'answer', chatId: 'reply' })
        chat.isStreaming = true
        await step()
        chat.isStreaming = false
        await step()
        chat.message.at(-1).data = 'corrected'
        await step()
        options.onOutputMessage('reply')
        return true
    })
    socket.receive(send)
    await vi.waitFor(() => expect(streams()).toHaveLength(1), { timeout: 3000 })
    expect(streams()[0].complete).toBeUndefined()
    next()
    await vi.waitFor(() => expect(streams()).toHaveLength(2), { timeout: 3000 })
    expect(streams()[1]).toMatchObject({ text: 'answer', complete: true })
    next()
    await vi.waitFor(() => expect(streams()).toHaveLength(3), { timeout: 3000 })
    expect(streams()[2]).toMatchObject({ text: 'corrected', complete: true })
    next()
    await vi.waitFor(() => expect(ended()?.state).toBe('done'))
})

test('a page gets the drawn reply without waiting for its translation', async () => {
    db.autoTranslate = true
    let translated!: () => void
    mocks.display.add(() => 'drawn')
    mocks.translateHTML.mockImplementation(async (html: string) => {
        await new Promise<void>(resolve => { translated = resolve })
        return html
    })
    mocks.generate.mockImplementation(async (_idx, options) => {
        db.characters[0].chats[0].message.push({ role: 'char', data: 'answer', chatId: 'reply' })
        options.onOutputMessage('reply')
        return true
    })
    socket.receive(send)
    await vi.waitFor(() => expect(mocks.translateHTML).toHaveBeenCalledOnce())
    const lookup = mocks.lookup.mock.calls[0][0]
    expect(await lookup({ chaId: 'char', chatId: 'chat', messageId: 'reply', index: 1, swipe: 0, text: 'answer' }, 'answer')).toBe('drawn')
    expect(ended()).toBeUndefined()
    translated()
    await vi.waitFor(() => expect(ended()?.state).toBe('done'))
})

test.each([true, false])('manual continue respects say-nothing and retains the previous swipes (enabled=%s)', async enabled => {
    db.useSayNothing = enabled
    const old = { role: 'char', data: 'before', chatId: 'original', swipes: ['before', 'alt'] }
    mocks.fetchChat.mockResolvedValue({ chat: { id: 'chat', message: [{ ...old }] }, deltaBase: null })
    const edit = vi.fn((text: string) => text)
    mocks.edits.add(edit)
    mocks.generate.mockImplementation(async (_idx, options) => {
        const target = db.characters[0].chats[0].message.at(-1)!
        expect(options.continue).toBe(true)
        expect(target.data).toBe(enabled ? '*says nothing*' : 'before')
        expect(options.continueInputId).toBe(enabled ? target.chatId : undefined)
        target.role = 'char'
        target.data += 'next'
        options.onOutputMessage(target.chatId)
        return true
    })
    socket.receive({ ...send, mode: 'continue', text: '' })
    await vi.waitFor(() => expect(ended()?.state).toBe('done'))
    // The wire payload omits the unchanged prefix. Reconstruct the stored chat.
    const [, , , delta, base] = mocks.save.mock.calls.at(-1)!
    expect(base?.count ?? 0).toBe(enabled ? 1 : 0)
    const saved = [...[old].slice(0, base?.count ?? 0), ...delta.message]
    expect(saved).toHaveLength(enabled ? 2 : 1)
    expect(saved[0]).toMatchObject({ ...old, data: enabled ? 'before' : 'beforenext' })
    if (enabled) {
        expect(saved[1]).toMatchObject({ role: 'char', data: '*says nothing*next' })
        expect(saved[1].chatId).toBeTruthy()
        expect(saved[1].chatId).not.toBe('original')
    }
    expect(edit).not.toHaveBeenCalled()
    expect(frames.some(f => f.type === 'input-saved')).toBe(false)
})

test('failed manual continue does not persist the temporary input', async () => {
    const original = { role: 'char', data: 'answer', chatId: 'original' }
    mocks.fetchChat.mockResolvedValue({ chat: { id: 'chat', message: [original] }, deltaBase: null })
    mocks.generate.mockImplementation(async (_idx, options) => {
        options.onGenerationError('failed')
        return false
    })
    socket.receive({ ...send, mode: 'continue', text: '' })
    await vi.waitFor(() => expect(ended()?.state).toBe('error'))
    const [, , , delta, base] = mocks.save.mock.calls.at(-1)!
    expect(base?.count).toBe(1)
    expect(delta.message).toEqual([])
    expect(db.characters[0].chats[0].message).toEqual([original])
})

test.each([false, true])('preview without text omits input hooks and writes (messages=%s)', async messagesOnly => {
    const edit = vi.fn()
    mocks.edits.add(edit)
    mocks.generate.mockResolvedValueOnce(true)
    socket.receive({ type: 'preview', requestId: 'p', chaId: 'char', chatId: 'chat', messagesOnly })
    await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({
        requestId: 'p', ok: true, prompt: messagesOnly ? [{ role: 'user', content: 'saved' }] : { model: 'example' },
    })))
    expect(mocks.generate).toHaveBeenCalledWith(-1, expect.objectContaining({ preview: messagesOnly, previewPrompt: !messagesOnly }))
    expect(edit).not.toHaveBeenCalled()
    expect(mocks.save).not.toHaveBeenCalled()
})

test('summary translation preserves empty character context without appending a message', async () => {
    socket.receive({ type: 'preview', requestId: 'summary', chaId: 'char', chatId: 'chat', text: 'summary',
        bodyTranslation: { index: -1, messageId: '', summary: true, regenerate: true } })
    await vi.waitFor(() => expect(mocks.translateHTML).toHaveBeenCalledWith('summary', false, '', -1, true, expect.any(Object)))
    expect(mocks.generate).not.toHaveBeenCalled()
    expect(mocks.save).not.toHaveBeenCalled()
})

test('body translation targets the original message and rejects a replaced message without billing', async () => {
    const original = { role: 'char', data: 'raw', chatId: 'reply' }
    mocks.fetchChat.mockResolvedValue({ chat: { id: 'chat', message: [original] }, deltaBase: null })
    const request = { type: 'preview', requestId: 'body', chaId: 'char', chatId: 'chat', text: '<p>source</p>',
        bodyTranslation: { index: 0, messageId: 'reply', regenerate: true } }
    mocks.translateHTML.mockResolvedValueOnce('번역')
    socket.receive(request)
    await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({
        requestId: 'body', ok: true, prompt: expect.objectContaining({ value: '번역' }),
    })))
    expect(mocks.translateHTML).toHaveBeenCalledWith(request.text, false, expect.any(Object), 0, true, expect.any(Object))
    socket.receive({ ...request, requestId: 'stale', bodyTranslation: { ...request.bodyTranslation, messageId: 'gone' } })
    await vi.waitFor(() => expect(frames).toContainEqual(expect.objectContaining({ requestId: 'stale', ok: false })))
    expect(mocks.translateHTML).toHaveBeenCalledOnce()
    expect(mocks.translate).not.toHaveBeenCalled()
    expect(mocks.save).not.toHaveBeenCalled()
    expect(mocks.generate).not.toHaveBeenCalled()
    expect(original.data).toBe('raw')
})

test.each([true, false])('draft translation uses the core without sending or saving a message (reverse=%s)', async reverse => {
    const edit = vi.fn((text: string) => text)
    mocks.edits.add(edit)
    mocks.translate.mockResolvedValue('translated')
    socket.receive({ type: 'preview', requestId: 'draft', chaId: 'char', chatId: 'chat', text: 'hello', translateReverse: reverse })
    await vi.waitFor(() => expect(frames).toContainEqual({
        type: 'preview-result', requestId: 'draft', ok: true, prompt: 'translated',
    }))
    expect(mocks.translate).toHaveBeenCalledExactlyOnceWith('hello', reverse, expect.any(Object))
    expect(edit).not.toHaveBeenCalled()
    expect(mocks.generate).not.toHaveBeenCalled()
    expect(mocks.save).not.toHaveBeenCalled()
})

test('a failed reroll restores history without replaying a display hook', async () => {
    const old = { role: 'char', data: 'before', chatId: 'original' }
    mocks.fetchChat.mockResolvedValue({ chat: { id: 'chat', message: [old] }, deltaBase: null })
    const hook = vi.fn((value: string) => value)
    mocks.display.add(hook)
    mocks.generate.mockImplementation(async (_idx, options) => {
        options.onOutputMessage('original')
        options.onGenerationError('failed')
        return false
    })
    socket.receive({ ...send, mode: 'reroll' })
    await vi.waitFor(() => expect(ended()?.state).toBe('error'))
    expect(db.characters[0].chats[0].message).toEqual([old])
    expect(hook).not.toHaveBeenCalled()
})

test('only acknowledges saved input, then persists a late image before reporting done without a phone', async () => {
    const writes: string[][] = []
    mocks.generate.mockImplementation(async () => {
        expect(frames.some(f => f.type === 'input-saved')).toBe(true)
        db.characters[0].chats[0].message.push({ role: 'char', data: 'short reply' })
        return true
    })
    mocks.save.mockImplementation(async (_cha, _idx, _id, delta) => {
        expect(ended()).toBeUndefined()
        expect(isChatSaveBlockedByCore('chat')).toBe(true)
        writes.push(delta.message.map((m: { data: string }) => m.data))
        if (writes.length === 2) {
            await Promise.resolve()
            db.characters[0].chats[0].message[1].data += ' + image'
        }
        return 'ok'
    })
    socket.receive(send)
    await vi.waitFor(() => expect(ended()?.state).toBe('done'))
    expect(writes).toEqual([['hello'], ['short reply'], ['short reply + image']])
    expect(isChatSaveBlockedByCore('chat')).toBe(false)
})

test('a failed user-message write never starts generation or acknowledges the draft', async () => {
    mocks.save.mockRejectedValueOnce(new Error('write rejected'))
    socket.receive(send)
    await vi.waitFor(() => expect(ended()).toMatchObject({ state: 'error', error: 'write rejected' }))
    expect(frames.some(f => f.type === 'input-saved')).toBe(false)
    expect(mocks.generate).not.toHaveBeenCalled()
})

test.each(['raw', ''])('V3 sendChat preserves prepared input "%s" without composer hooks', async text => {
    const edit = vi.fn(() => 'changed')
    mocks.edits.add(edit)
    mocks.generate.mockResolvedValue(true)
    socket.receive({ ...send, pluginSend: true, text })
    await vi.waitFor(() => expect(ended()?.state).toBe('done'))
    expect(edit).not.toHaveBeenCalled()
    expect(mocks.generate).toHaveBeenCalledOnce()
    expect(db.characters[0].chats[0].message.map(m => m.data)).toEqual(text ? [text] : [])
})

test('stop frees the input hook queue without applying a late result or acknowledging the draft', async () => {
    let finish!: (text: string) => void
    const waiting = new Promise<string>(resolve => { finish = resolve })
    const edit = vi.fn((text: string) => text === 'hello' ? waiting : text)
    const next = vi.fn((text: string) => text + '!')
    mocks.edits.add(edit)
    mocks.edits.add(next)
    mocks.generate.mockResolvedValue(true)
    socket.receive(send)
    await vi.waitFor(() => expect(edit).toHaveBeenCalledWith('hello'))
    socket.receive({ type: 'stop', jobId: 'job' })
    await vi.waitFor(() => expect(ended()?.state).toBe('aborted'))
    expect(mocks.save).not.toHaveBeenCalled()
    expect(mocks.generate).not.toHaveBeenCalled()
    expect(frames.some(f => f.type === 'input-saved')).toBe(false)
    socket.receive({ ...send, jobId: 'next', text: 'retry' })
    await vi.waitFor(() => expect(frames.some(f => f.jobId === 'next' && f.state === 'done')).toBe(true))
    finish('cancelled translation')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(next).toHaveBeenCalledExactlyOnceWith('retry')
    expect(db.characters[0].chats[0].message.map(m => m.data)).toEqual(['retry!'])
    expect(mocks.generate).toHaveBeenCalledOnce()
})

test.each(['input', 'body'])('expired %s translation releases the queue even if the provider ignores abort', async kind => {
    const provider = kind === 'input' ? mocks.translate : mocks.translateHTML
    let release!: (value: string) => void
    provider.mockReturnValueOnce(new Promise<string>(resolve => { release = resolve }))
    mocks.generate.mockResolvedValue(true)
    socket.receive({ type: 'preview', requestId: 'stuck', chaId: 'char', chatId: 'chat', text: 'slow',
        ...(kind === 'input' ? { translateReverse: true } : { bodyTranslation: { index: -1, messageId: '', regenerate: false } }) })
    await vi.waitFor(() => expect(provider).toHaveBeenCalledOnce())
    socket.receive(send)
    socket.receive({ type: 'cancel-preview', requestId: 'stuck' })
    await vi.waitFor(() => expect(ended()?.state).toBe('done'))
    expect(provider.mock.calls[0].at(-1).abortSignal.aborted).toBe(true)
    release('late')
    await new Promise(resolve => setTimeout(resolve, 0))
    expect(frames).not.toContainEqual(expect.objectContaining({ requestId: 'stuck', ok: true }))
    expect(mocks.generate).toHaveBeenCalledOnce()
})

test('only the expired preview releases its edit hook, leaving the queued send intact', async () => {
    const edit = vi.fn((text: string) => text === 'preview' ? new Promise<string>(() => {}) : text)
    mocks.edits.add(edit)
    mocks.generate.mockResolvedValue(true)
    socket.receive({ type: 'preview', requestId: 'expired', chaId: 'char', chatId: 'chat', text: 'preview' })
    await vi.waitFor(() => expect(edit).toHaveBeenCalledWith('preview'))
    socket.receive(send)
    socket.receive({ type: 'cancel-preview', requestId: 'expired' })
    await vi.waitFor(() => expect(ended()?.state).toBe('done'))
    expect(mocks.generate).toHaveBeenCalledOnce()
    expect(db.characters[0].chats[0].message.map(m => m.data)).toEqual(['hello'])
})

test('unread storage changes do not restart plugins; a failed settings reload blocks generation', async () => {
    socket.receive({ type: 'plugin-storage', keys: ['unrelated'] })
    mocks.generate.mockResolvedValue(true)
    socket.receive(send)
    await vi.waitFor(() => expect(ended()?.state).toBe('done'))
    expect(mocks.reload).not.toHaveBeenCalled()
    mocks.reload.mockRejectedValueOnce(new Error('settings reload failed'))
    socket.receive({ type: 'plugin-storage', keys: ['settings'] })
    socket.receive({ ...send, jobId: 'another' })
    await vi.waitFor(() => expect(frames.find(f => f.jobId === 'another' && f.state === 'error')?.error).toBe('settings reload failed'))
    expect(mocks.generate).toHaveBeenCalledOnce()
})

test.each([true, false])('distinguishes inline generation error (%s) from quiet script stop', async (failed) => {
    mocks.generate.mockImplementation(async (_index, options) => {
        if (failed) options.onGenerationError('model failed')
        return false
    })
    socket.receive(send)
    await vi.waitFor(() => expect(ended()?.state).toBe(failed ? 'error' : 'done'))
    expect(ended()?.generated).toBeUndefined()
})

test('relays sanitized request status metadata and cleans up terminal entries in core memory', async () => {
    requestStatuses.set(new Map())
    mocks.generate.mockImplementation(async (_index, options) => {
        const now = Date.now()
        startStatus('req-1', { kind: 'main', label: 'Claude Opus', chatId: 'chat', now })
        appendText('req-1', { thinking: 'secret thought', response: 'hello world' }, now + 10)
        markPhase('req-1', 'retrying', now + 20)
        addBadge('req-1', { key: 'cache', text: 'hit 8k' })
        endStatus('req-1', 'done', { now: now + 30, usage: { thinkingTokens: 12, responseTokens: 34 } })
        options.onGenerationComplete?.({ elapsedMs: 1234, character: 'Alice' })
        return true
    })
    socket.receive(send)
    await vi.waitFor(() => expect(ended()?.state).toBe('done'))

    const statusFrames = frames.filter(f => f.type === 'request-status')
    expect(statusFrames.length).toBeGreaterThan(0)
    const doneFrame = statusFrames.findLast(f => f.entry?.id === 'req-1')!
    expect(doneFrame.entry).toMatchObject({
        id: 'req-1',
        label: 'Claude Opus',
        phase: 'done',
        thinkingTokens: 12,
        responseTokens: 34,
        retryAttempt: 1,
        badges: [{ key: 'cache', text: 'hit 8k' }],
    })
    const serialized = JSON.stringify(statusFrames)
    expect(serialized).not.toContain('secret thought')
    expect(serialized).not.toContain('hello world')

    // Terminal completion metadata is attached ONLY on successful non-trigger generation.
    expect(ended()).toMatchObject({ state: 'done', generated: true, elapsedMs: 1234, character: 'Alice' })

    // Core auto-evicts terminal status entries after the grace window without emitting a removed frame.
    await vi.waitFor(() => expect(get(requestStatuses).has('req-1')).toBe(false), { timeout: 3000 })
    expect(frames.some(f => f.type === 'request-status' && f.removed === 'req-1')).toBe(false)
})

test('never marks trigger, error, or aborted jobs as generated for completion notifications', async () => {
    mocks.generate.mockImplementation(async (_index, options) => {
        options.onGenerationComplete?.({ elapsedMs: 500, character: 'Alice' })
        options.onGenerationError('boom')
        return false
    })
    socket.receive(send)
    await vi.waitFor(() => expect(ended()?.state).toBe('error'))
    expect(ended()?.generated).toBeUndefined()

    socket.receive({ ...send, jobId: 'trig', mode: 'trigger', trigger: { kind: 'manual', key: 'go' } })
    await vi.waitFor(() => expect(frames.find(f => f.jobId === 'trig' && f.state === 'done')).toBeTruthy())
    expect(frames.find(f => f.jobId === 'trig' && f.state === 'done')?.generated).toBeUndefined()
})

test('P4 auto-suggest: disabled makes zero extra model calls; enabled generates once and preserves reply body on failure', async () => {
    // 1) Disabled: zero calls to requestChatData
    db.useAutoSuggestions = false
    mocks.generate.mockImplementation(async (_idx, options) => {
        db.characters[0].chats[0].message.push({ role: 'char', data: 'Reply 1', chatId: 'm-r1' })
        options.onOutputMessage?.('m-r1')
        return true
    })
    socket.receive({ ...send, jobId: 's-off' })
    await vi.waitFor(() => expect(frames.find(f => f.jobId === 's-off' && f.state === 'done')).toBeTruthy())
    expect(mocks.requestChatData).not.toHaveBeenCalled()

    // 2) Enabled + succeeds: called once, persisted in chat.suggestMessages
    db.useAutoSuggestions = true
    mocks.requestChatData.mockResolvedValueOnce({ type: 'success', result: '- Option A\n- Option B' })
    mocks.generate.mockImplementation(async (_idx, options) => {
        db.characters[0].chats[0].message.push({ role: 'char', data: 'Reply 2', chatId: 'm-r2' })
        options.onOutputMessage?.('m-r2')
        return true
    })
    socket.receive({ ...send, jobId: 's-on', text: 'next' })
    await vi.waitFor(() => expect(frames.find(f => f.jobId === 's-on' && f.state === 'done')).toBeTruthy())
    expect(mocks.requestChatData).toHaveBeenCalledTimes(1)
    expect(db.characters[0].chats[0].suggestMessages).toEqual(['Option A', 'Option B'])
    expect(frames.find(f => f.jobId === 's-on' && f.state === 'done')?.suggestError).toBeUndefined()

    // 3) Enabled + auto-suggest fails: reply body preserved, job stays done with suggestError
    mocks.requestChatData.mockResolvedValueOnce({ type: 'fail', result: 'Submodel quota' })
    mocks.generate.mockImplementation(async (_idx, options) => {
        db.characters[0].chats[0].message.push({ role: 'char', data: 'Reply 3 preserved', chatId: 'm-r3' })
        options.onOutputMessage?.('m-r3')
        return true
    })
    socket.receive({ ...send, jobId: 's-fail', text: 'third' })
    await vi.waitFor(() => expect(frames.find(f => f.jobId === 's-fail' && f.state === 'done')).toBeTruthy())
    expect(db.characters[0].chats[0].message.at(-1)?.data).toBe('Reply 3 preserved')
    expect(frames.find(f => f.jobId === 's-fail' && f.state === 'done')?.suggestError).toBe('Submodel quota')

    // 4) Manual reroll via mode='suggest': updates suggestMessages without adding chat messages
    const persistedMessages = [...db.characters[0].chats[0].message]
    mocks.fetchChat.mockResolvedValueOnce({
        chat: { id: 'chat', message: persistedMessages.map(m => ({ ...m })), suggestMessages: [] },
        deltaBase: null,
    })
    const msgCountBefore = persistedMessages.length
    mocks.requestChatData.mockResolvedValueOnce({ type: 'success', result: '- Fresh 1\n- Fresh 2' })
    socket.receive({ type: 'send', mode: 'suggest', jobId: 's-reroll', chaId: 'char', chatId: 'chat' })
    await vi.waitFor(() => expect(frames.find(f => f.jobId === 's-reroll' && f.state === 'done')).toBeTruthy())
    expect(db.characters[0].chats[0].message).toHaveLength(msgCountBefore)
    expect(db.characters[0].chats[0].suggestMessages).toEqual(['Fresh 1', 'Fresh 2'])
})

test('P4 server .po batch: runs sequentially, suppresses stream leakage, uploads artifact, skips auto-suggest, reports failures', async () => {
    db.useAutoSuggestions = true
    const uploadedArtifacts: Array<{ jobId: string, fileName: string, content: string, translatedCount: number, totalCount: number }> = []
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
        const headers = (init?.headers ?? {}) as Record<string, string>
        const bodyBytes = init?.body instanceof Uint8Array ? init.body : new Uint8Array()
        const content = new TextDecoder().decode(bodyBytes)
        const fileName = decodeURIComponent(headers['x-batch-file-name'] || '')
        const translatedCount = Number(headers['x-batch-translated-count'] || 0)
        const totalCount = Number(headers['x-batch-total-count'] || 0)
        const partial = headers['x-batch-partial'] === '1'
        uploadedArtifacts.push({
            jobId: headers['x-batch-job-id'] || '',
            fileName,
            content,
            translatedCount,
            totalCount,
        })
        return new Response(JSON.stringify({
            ok: true,
            artifact: {
                id: 'art-1',
                fileName,
                bytes: bodyBytes.byteLength,
                translated: translatedCount,
                total: totalCount,
                partial,
                createdAt: Date.now(),
            },
        }), { status: 200, headers: { 'Content-Type': 'application/json' } })
    }))

    const poContent = [
        'msgid ""',
        'msgstr ""',
        '"Content-Type: text/plain; charset=UTF-8\\n"',
        '',
        '#. Note = Greeting',
        'msgid "SECRET_PO_LINE_ONE"',
        'msgstr ""',
        '',
        'msgid "SECRET_PO_LINE_TWO"',
        'msgstr ""',
    ].join('\n')

    const poInput = vi.fn((text: string) => text)
    mocks.edits.add(poInput)
    let call = 0
    mocks.generate.mockImplementation(async (_idx, options) => {
        call += 1
        if (call === 1) {
            db.characters[0].chats[0].message.push({ role: 'char', data: '번역 첫째', chatId: 'm-po-1' })
            options.onOutputMessage?.('m-po-1')
            return true
        }
        options.onGenerationError('rate limited on entry 2')
        return false
    })

    socket.receive({
        type: 'batch',
        jobId: 'po-job-1',
        kind: 'po',
        chaId: 'char',
        chatId: 'chat',
        fileName: 'story.po',
        content: poContent,
    })

    await vi.waitFor(() => expect(frames.find(f => f.jobId === 'po-job-1' && f.type === 'job' && f.state === 'done')).toBeTruthy())

    expect(poInput).not.toHaveBeenCalled()
    // Never leaks raw .po input or stream text into WS frames
    const wsSerialized = JSON.stringify(frames)
    expect(wsSerialized).not.toContain('SECRET_PO_LINE_ONE')
    expect(wsSerialized).not.toContain('SECRET_PO_LINE_TWO')
    expect(wsSerialized).not.toContain('번역 첫째')
    expect(frames.some(f => f.type === 'stream' && f.jobId === 'po-job-1')).toBe(false)

    // Auto-suggest is never called for .po translation batches
    expect(mocks.requestChatData).not.toHaveBeenCalled()

    // Artifact was uploaded with translated first entry and original second entry preserved
    expect(uploadedArtifacts.length).toBeGreaterThanOrEqual(1)
    const latestUpload = uploadedArtifacts.at(-1)!
    expect(latestUpload.fileName).toBe('translated-story.po')
    expect(latestUpload.content).toContain('msgstr "번역 첫째"')
    expect(latestUpload.content).toContain('msgid "SECRET_PO_LINE_TWO"\nmsgstr ""')

    // Batch progress reflects 1 succeeded, 1 failed at generate stage
    const finalBatchFrame = frames.findLast(f => f.type === 'batch-progress' && f.jobId === 'po-job-1')
    expect(finalBatchFrame?.progress).toMatchObject({
        total: 2,
        completed: 2,
        succeeded: 1,
        failed: 1,
    })
    expect(finalBatchFrame?.failures).toEqual([
        { index: 2, stage: 'generate', error: 'rate limited on entry 2' },
    ])
})

test('P4 server /multisend batch: handles clearMode, sequential execution, partial failure, and single final auto-suggest', async () => {
    db.useAutoSuggestions = true
    mocks.fetchChat.mockResolvedValue({
        chat: {
            id: 'chat',
            message: [{ role: 'user', data: 'old msg', chatId: 'm-old' }],
            suggestMessages: ['stale'],
        },
        deltaBase: null,
    })
    mocks.requestChatData.mockResolvedValueOnce({ type: 'success', result: '- After batch 1' })

    let call = 0
    mocks.generate.mockImplementation(async (_idx, options) => {
        call += 1
        if (call === 2) return false
        db.characters[0].chats[0].message.push({ role: 'char', data: `Reply #${call}`, chatId: `m-ms-${call}` })
        options.onOutputMessage?.(`m-ms-${call}`)
        return true
    })

    socket.receive({
        type: 'batch',
        jobId: 'ms-job-1',
        kind: 'multisend',
        chaId: 'char',
        chatId: 'chat',
        clearMode: true,
        items: ['SECRET_MULTISEND_1', 'SECRET_MULTISEND_2', 'SECRET_MULTISEND_3'],
    })

    await vi.waitFor(() => expect(frames.find(f => f.jobId === 'ms-job-1' && f.type === 'job' && f.state === 'done')).toBeTruthy())

    // Old message was cleared before item 1 ran
    expect(db.characters[0].chats[0].message.some(m => m.data === 'old msg')).toBe(false)
    // All 3 items attempted sequentially; 2 succeeded, 1 failed
    expect(mocks.generate).toHaveBeenCalledTimes(3)
    const finalBatch = frames.findLast(f => f.type === 'batch-progress' && f.jobId === 'ms-job-1')
    expect(finalBatch?.progress).toMatchObject({ total: 3, completed: 3, succeeded: 2, failed: 1 })
    // Raw batch item text never appears in batch-progress frames
    const batchFramesJson = JSON.stringify(frames.filter(f => f.type === 'batch-progress'))
    expect(batchFramesJson).not.toContain('SECRET_MULTISEND_1')
    // Auto-suggest ran exactly once after the batch finished (not per item)
    expect(mocks.requestChatData).toHaveBeenCalledTimes(1)
    expect(db.characters[0].chats[0].suggestMessages).toEqual(['After batch 1'])
})

test('server .po preserves existing room history and prior entries across failure and stop', async () => {
    const existing = [
        { role: 'user', data: 'existing user line', chatId: 'old-u' },
        { role: 'char', data: 'existing char line', chatId: 'old-c' },
    ]
    mocks.fetchChat.mockResolvedValue({
        chat: { id: 'chat', message: existing.map(m => ({ ...m })), suggestMessages: [] },
        deltaBase: null,
    })
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, artifact: { artifactId: 'a1' } }), { status: 200 })))

    const poContent = [
        'msgid "PO_ONE"',
        'msgstr ""',
        '',
        'msgid "PO_TWO"',
        'msgstr ""',
        '',
        'msgid "PO_THREE"',
        'msgstr ""',
    ].join('\n')

    let call = 0
    mocks.generate.mockImplementation(async (_idx, options) => {
        call += 1
        if (call === 1) {
            db.characters[0].chats[0].message.push({ role: 'char', data: '번역1', chatId: 'po-c-1' })
            options.onOutputMessage?.('po-c-1')
            return true
        }
        if (call === 2) {
            options.onGenerationError('entry 2 failed')
            return false
        }
        // Entry 3 gets stopped mid-generation
        socket.receive({ type: 'stop', jobId: 'po-history-1' })
        return false
    })

    socket.receive({
        type: 'batch',
        jobId: 'po-history-1',
        kind: 'po',
        chaId: 'char',
        chatId: 'chat',
        fileName: 'hist.po',
        content: poContent,
    })

    await vi.waitFor(() => expect(frames.find(f => f.jobId === 'po-history-1' && f.type === 'job' && f.state === 'aborted')).toBeTruthy())

    const msgs = db.characters[0].chats[0].message
    expect(msgs[0]).toMatchObject({ role: 'user', data: 'existing user line' })
    expect(msgs[1]).toMatchObject({ role: 'char', data: 'existing char line' })
    expect(msgs[2].data).toContain('PO_ONE')
    expect(msgs[3]).toMatchObject({ role: 'char', data: '번역1' })
    expect(msgs[4].data).toContain('PO_TWO')
    expect(msgs[5].data).toContain('PO_THREE')
    // Every persisted delta kept the 2 pre-existing room messages as an untouched prefix (never wiped to [])
    expect(mocks.save.mock.calls.length).toBeGreaterThanOrEqual(4)
    expect(mocks.save.mock.calls[0][4]).toMatchObject({ count: 2 })
    expect((mocks.save.mock.calls[0][3].message as Array<{ data: string }>)[0].data).toContain('PO_ONE')
    for (const call of mocks.save.mock.calls) {
        const base = call[4] as { count: number } | null
        expect(base).not.toBeNull()
        expect(base!.count).toBeGreaterThanOrEqual(2)
    }
    expect(mocks.save.mock.calls.some(c => {
        const savedMsgs = c[3]?.message as Array<{ data: string }> | undefined
        return Array.isArray(savedMsgs) && savedMsgs.some(m => m.data === '번역1')
    })).toBe(true)
})

test('P0 server batch: input save failure aborts without calling model and preserves prior history/items', async () => {
    mocks.fetchChat.mockResolvedValue({
        chat: { id: 'chat', message: [{ role: 'user', data: 'original msg', chatId: 'orig' }], suggestMessages: [] },
        deltaBase: null,
    })
    let saveCalls = 0
    mocks.save.mockImplementation(async () => {
        saveCalls += 1
        // Save #1 = item 1 input, #2 = item 1 output, #3 = item 2 input -> fail here!
        if (saveCalls === 3) throw new Error('disk write failed on item 2 input')
        return 'ok'
    })
    mocks.generate.mockImplementation(async (_idx, options) => {
        db.characters[0].chats[0].message.push({ role: 'char', data: 'Reply 1', chatId: 'm-1' })
        options.onOutputMessage?.('m-1')
        return true
    })

    socket.receive({
        type: 'batch',
        jobId: 'batch-input-save-fail',
        kind: 'multisend',
        chaId: 'char',
        chatId: 'chat',
        clearMode: false,
        items: ['Item 1', 'Item 2'],
    })

    await vi.waitFor(() => expect(frames.find(f => f.jobId === 'batch-input-save-fail' && f.type === 'job' && f.state === 'error')).toBeTruthy())

    // Model was called ONLY for item 1, NEVER for item 2 whose input save failed
    expect(mocks.generate).toHaveBeenCalledTimes(1)
    const jobErr = frames.find(f => f.jobId === 'batch-input-save-fail' && f.type === 'job' && f.state === 'error')
    expect(jobErr?.error).toContain('disk write failed on item 2 input')
    const finalBatch = frames.findLast(f => f.type === 'batch-progress' && f.jobId === 'batch-input-save-fail')
    expect(finalBatch?.failures).toContainEqual({ index: 2, stage: 'save', error: 'disk write failed on item 2 input' })
    // Memory restored to [original, Item 1, Reply 1] without the unsaved Item 2
    expect(db.characters[0].chats[0].message.map(m => m.data)).toEqual(['original msg', 'Item 1', 'Reply 1'])
})

test('P0 server batch: saves confirmed output before display/translate, re-saves on mutation via saveFinalChat, and surfaces save/postprocess/suggest failures', async () => {
    const order: string[] = []
    mocks.display.add((text) => {
        order.push('display')
        ;(db.characters[0].chats[0] as any).note = 'mutated by display'
        return `rendered:${text}`
    })
    db.autoTranslate = true
    mocks.translateHTML.mockImplementationOnce(async (html: string, _r: boolean, _c: any, _i: number, _g: boolean, opts?: any) => {
        order.push('translate')
        opts?.onError?.('Translator 429')
        return html
    })
    mocks.save.mockImplementation(async (_cha, _idx, _id, delta) => {
        order.push(`save:${delta.message.at(-1)?.data ?? ''}:${delta.note ?? ''}`)
        return 'ok'
    })
    mocks.generate.mockImplementation(async (_idx, options) => {
        db.characters[0].chats[0].message.push({ role: 'char', data: 'Confirmed reply', chatId: 'm-p0' })
        options.onOutputMessage?.('m-p0')
        return true
    })

    // Case A: output saved BEFORE display & translate, Pass 2 re-saves display mutation, translate error is NOT swallowed
    socket.receive({
        type: 'batch',
        jobId: 'batch-p0-order',
        kind: 'multisend',
        chaId: 'char',
        chatId: 'chat',
        items: ['Prompt A'],
    })
    await vi.waitFor(() => expect(frames.find(f => f.jobId === 'batch-p0-order' && f.type === 'job' && f.state === 'error')).toBeTruthy())

    const firstOutputSaveIdx = order.indexOf('save:Confirmed reply:')
    const displayIdx = order.indexOf('display')
    const translateIdx = order.indexOf('translate')
    const secondOutputSaveIdx = order.findIndex((entry, idx) => idx > displayIdx && entry.endsWith(':mutated by display'))
    expect(firstOutputSaveIdx).toBeGreaterThan(-1)
    expect(displayIdx).toBeGreaterThan(firstOutputSaveIdx)
    expect(translateIdx).toBeGreaterThan(firstOutputSaveIdx)
    expect(secondOutputSaveIdx).toBeGreaterThan(displayIdx)
    const batchOrderFrame = frames.findLast(f => f.type === 'batch-progress' && f.jobId === 'batch-p0-order')
    expect(batchOrderFrame?.failures).toContainEqual({ index: 1, stage: 'postprocess', error: 'Translator 429' })

    // Case B: batch-final auto-suggest failure and final save failure are NOT swallowed, and save failure triggers recovery save
    mocks.display.clear()
    db.autoTranslate = false
    db.useAutoSuggestions = true
    mocks.trackChatForSave.mockClear()
    mocks.requestImmediateSave.mockClear()
    mocks.requestChatData.mockResolvedValueOnce({ type: 'fail', result: 'Suggest quota exceeded' })
    let saveStep = 0
    mocks.save.mockImplementation(async () => {
        saveStep += 1
        // 1=input, 2=output Pass1, 3=final batch save -> fail!
        if (saveStep === 3) throw new Error('final batch save failed')
        return 'ok'
    })
    socket.receive({
        type: 'batch',
        jobId: 'batch-p0-suggest-save',
        kind: 'multisend',
        chaId: 'char',
        chatId: 'chat',
        items: ['Prompt B'],
    })
    await vi.waitFor(() => expect(frames.find(f => f.jobId === 'batch-p0-suggest-save' && f.type === 'job' && f.state === 'error')).toBeTruthy())
    const jobFrame = frames.find(f => f.jobId === 'batch-p0-suggest-save' && f.type === 'job' && f.state === 'error')
    expect(jobFrame?.error).toContain('final batch save failed')
    const finalProg = frames.findLast(f => f.type === 'batch-progress' && f.jobId === 'batch-p0-suggest-save')
    expect(finalProg?.failures).toEqual([
        { index: 1, stage: 'postprocess', error: 'Suggest quota exceeded' },
        { index: 1, stage: 'save', error: 'final batch save failed' },
    ])
    // Because final save failed, current.saved was NOT marked true and recovery autosave was queued
    expect(mocks.trackChatForSave).toHaveBeenCalledWith('char', 'chat')
    expect(mocks.requestImmediateSave).toHaveBeenCalled()
})

test('server TTS receiver presence: tracks hello_ack/sse-clients/disconnect, excludes .po, and gates /multisend & normal send', async () => {
    mocks.generate.mockImplementation(async (_idx, options) => {
        db.characters[0].chats[0].message.push({ role: 'char', data: 'Spoken reply', chatId: 'm-tts' })
        options.onOutputMessage?.('m-tts')
        return true
    })

    // 1) Normal send with default hello_ack (0 SSE clients) -> canDispatch() is false
    mocks.setCoreTtsHandlers.mockClear()
    socket.receive({ type: 'send', jobId: 'tts-send-0', chaId: 'char', chatId: 'chat', text: 'hi', mode: 'send' })
    await vi.waitFor(() => expect(frames.find(f => f.jobId === 'tts-send-0' && f.state === 'done')).toBeTruthy())
    const sendCall0 = mocks.setCoreTtsHandlers.mock.calls.find(c => typeof c[0] === 'function')
    expect(sendCall0).toBeTruthy()
    expect(typeof sendCall0?.[2]).toBe('function')
    expect(sendCall0![2]!()).toBe(false)

    // 2) SSE device connects -> canDispatch() becomes true; disconnect -> false
    socket.receive({ type: 'sse-clients', count: 1 })
    expect(sendCall0![2]!()).toBe(true)
    socket.receive({ type: 'sse-clients', count: 0 })
    expect(sendCall0![2]!()).toBe(false)

    // 3) .po batch with connected SSE devices STILL passes null handler (TTS excluded)
    socket.receive({ type: 'sse-clients', count: 2 })
    mocks.setCoreTtsHandlers.mockClear()
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({ ok: true, artifact: { artifactId: 'a-tts' } }), { status: 200 })))
    socket.receive({
        type: 'batch',
        jobId: 'tts-po-1',
        kind: 'po',
        chaId: 'char',
        chatId: 'chat',
        fileName: 'voice.po',
        content: 'msgid "Hello"\nmsgstr ""\n',
    })
    await vi.waitFor(() => expect(frames.find(f => f.jobId === 'tts-po-1' && f.type === 'job' && f.state === 'done')).toBeTruthy())
    expect(mocks.setCoreTtsHandlers).toHaveBeenCalledWith(null, null)
    expect(mocks.setCoreTtsHandlers.mock.calls.some(c => typeof c[0] === 'function')).toBe(false)

    // 4) /multisend batch installs TTS handler gated by live SSE count (true while count=2, false after WS close)
    mocks.setCoreTtsHandlers.mockClear()
    socket.receive({
        type: 'batch',
        jobId: 'tts-ms-1',
        kind: 'multisend',
        chaId: 'char',
        chatId: 'chat',
        items: ['Line 1'],
    })
    await vi.waitFor(() => expect(frames.find(f => f.jobId === 'tts-ms-1' && f.type === 'job' && f.state === 'done')).toBeTruthy())
    const msCall = mocks.setCoreTtsHandlers.mock.calls.find(c => typeof c[0] === 'function')
    expect(msCall).toBeTruthy()
    expect(msCall![2]!()).toBe(true)

    // WS disconnect resets receiver count to 0 immediately
    socket.close()
    expect(msCall![2]!()).toBe(false)
})

test('P4 batch auto-suggest skips billing when an earlier item succeeded but the last item failed at model or input, or had its output deleted/replaced', async () => {
    db.useAutoSuggestions = true

    // Case 1: item 1 succeeds, last item (item 2) fails at model leaving user text at tail -> zero suggest calls
    let call = 0
    mocks.generate.mockImplementation(async (_idx, options) => {
        call += 1
        if (call === 1) {
            db.characters[0].chats[0].message.push({ role: 'char', data: 'First reply', chatId: 'm-b1' })
            options.onOutputMessage?.('m-b1')
            return true
        }
        options.onGenerationError?.('model failed on item 2')
        return false
    })
    socket.receive({
        type: 'batch',
        jobId: 'batch-last-gen-fail',
        kind: 'multisend',
        chaId: 'char',
        chatId: 'chat',
        items: ['Item 1', 'Item 2'],
    })
    await vi.waitFor(() => expect(frames.find(f => f.jobId === 'batch-last-gen-fail' && f.type === 'job' && f.state === 'done')).toBeTruthy())
    expect(frames.findLast(f => f.type === 'batch-progress' && f.jobId === 'batch-last-gen-fail')?.progress).toMatchObject({
        total: 2, completed: 2, succeeded: 1, failed: 1,
    })
    expect(db.characters[0].chats[0].message.at(-1)).toMatchObject({ role: 'user', data: 'Item 2' })
    expect(mocks.requestChatData).not.toHaveBeenCalled()

    // Case 2: prepared batch inputs bypass composer hooks, including ones that reject a string.
    mocks.requestChatData.mockClear()
    mocks.edits.add((text) => {
        if (text === 'Bad Input 2') throw new Error('input hook rejected item 2')
        return text
    })
    mocks.generate.mockImplementation(async (_idx, options) => {
        if (db.characters[0].chats[0].message.at(-1)?.data === 'Bad Input 2') return false
        db.characters[0].chats[0].message.push({ role: 'char', data: 'Item 1 reply', chatId: 'm-b2-1' })
        options.onOutputMessage?.('m-b2-1')
        return true
    })
    socket.receive({
        type: 'batch',
        jobId: 'batch-last-input-fail',
        kind: 'multisend',
        chaId: 'char',
        chatId: 'chat',
        items: ['Good Input 1', 'Bad Input 2'],
    })
    await vi.waitFor(() => expect(frames.find(f => f.jobId === 'batch-last-input-fail' && f.type === 'job' && f.state === 'done')).toBeTruthy())
    expect(db.characters[0].chats[0].message.at(-1)).toMatchObject({ role: 'user', data: 'Bad Input 2' })
    expect(mocks.requestChatData).not.toHaveBeenCalled()
    mocks.edits.clear()

    // Case 3: last item succeeds at generation, but display hook deletes its output so an older char reply or user prompt is left at tail -> zero suggest calls
    mocks.requestChatData.mockClear()
    mocks.display.add((text) => {
        const msgs = db.characters[0].chats[0].message
        if (msgs.at(-1)?.chatId === 'm-b3-2') {
            msgs.pop()
        }
        return text
    })
    let call3 = 0
    mocks.generate.mockImplementation(async (_idx, options) => {
        call3 += 1
        const id = `m-b3-${call3}`
        db.characters[0].chats[0].message.push({ role: 'char', data: `Reply ${call3}`, chatId: id })
        options.onOutputMessage?.(id)
        return true
    })
    socket.receive({
        type: 'batch',
        jobId: 'batch-last-deleted-output',
        kind: 'multisend',
        chaId: 'char',
        chatId: 'chat',
        items: ['Prompt 1', 'Prompt 2'],
    })
    await vi.waitFor(() => expect(frames.find(f => f.jobId === 'batch-last-deleted-output' && f.type === 'job' && f.state === 'done')).toBeTruthy())
    expect(mocks.requestChatData).not.toHaveBeenCalled()
    mocks.display.clear()
})

test('P4 general auto-suggest skips deleted output or user-message replacement by hook while preserving manual reroll and normal success', async () => {
    db.useAutoSuggestions = true

    // 1) Output deleted by hook after onOutputMessage -> zero suggest calls
    mocks.display.add((text) => {
        const msgs = db.characters[0].chats[0].message
        const idx = msgs.findIndex(m => m.chatId === 'm-del')
        if (idx !== -1) msgs.splice(idx, 1)
        return text
    })
    mocks.generate.mockImplementation(async (_idx, options) => {
        db.characters[0].chats[0].message.push({ role: 'char', data: 'Will be deleted', chatId: 'm-del' })
        options.onOutputMessage?.('m-del')
        return true
    })
    socket.receive({ ...send, jobId: 's-deleted', text: 'first' })
    await vi.waitFor(() => expect(frames.find(f => f.jobId === 's-deleted' && f.state === 'done')).toBeTruthy())
    expect(mocks.requestChatData).not.toHaveBeenCalled()
    mocks.display.clear()

    // 2) Output replaced by user message via hook -> zero suggest calls
    mocks.display.add((text) => {
        const msgs = db.characters[0].chats[0].message
        const last = msgs.at(-1)
        if (last?.chatId === 'm-replaced') {
            last.role = 'user'
        }
        return text
    })
    mocks.generate.mockImplementation(async (_idx, options) => {
        db.characters[0].chats[0].message.push({ role: 'char', data: 'Turned into user', chatId: 'm-replaced' })
        options.onOutputMessage?.('m-replaced')
        return true
    })
    socket.receive({ ...send, jobId: 's-replaced', text: 'second' })
    await vi.waitFor(() => expect(frames.find(f => f.jobId === 's-replaced' && f.state === 'done')).toBeTruthy())
    expect(mocks.requestChatData).not.toHaveBeenCalled()
    mocks.display.clear()

    // 3) Normal confirmed char reply still generates auto-suggestions once
    mocks.requestChatData.mockResolvedValueOnce({ type: 'success', result: '- Normal 1\n- Normal 2' })
    mocks.generate.mockImplementation(async (_idx, options) => {
        db.characters[0].chats[0].message.push({ role: 'char', data: 'Valid reply', chatId: 'm-valid' })
        options.onOutputMessage?.('m-valid')
        return true
    })
    socket.receive({ ...send, jobId: 's-valid', text: 'third' })
    await vi.waitFor(() => expect(frames.find(f => f.jobId === 's-valid' && f.state === 'done')).toBeTruthy())
    expect(mocks.requestChatData).toHaveBeenCalledTimes(1)
    expect(db.characters[0].chats[0].suggestMessages).toEqual(['Normal 1', 'Normal 2'])

    // 4) Manual reroll (mode='suggest') still works even when tail is a user message or useAutoSuggestions=false
    db.useAutoSuggestions = false
    mocks.fetchChat.mockResolvedValueOnce({
        chat: {
            id: 'chat',
            message: [{ role: 'user', data: 'only user text', chatId: 'm-u-only' }],
            suggestMessages: [],
        },
        deltaBase: null,
    })
    mocks.requestChatData.mockResolvedValueOnce({ type: 'success', result: '- Manual 1' })
    socket.receive({ type: 'send', mode: 'suggest', jobId: 's-manual-ok', chaId: 'char', chatId: 'chat' })
    await vi.waitFor(() => expect(frames.find(f => f.jobId === 's-manual-ok' && f.state === 'done')).toBeTruthy())
    expect(mocks.requestChatData).toHaveBeenCalledTimes(2)
    expect(db.characters[0].chats[0].suggestMessages).toEqual(['Manual 1'])
})

test('an unused core offers a reload only while neither a job nor a plugin request runs', async () => {
    const asked = async () => {
        frames.length = 0
        socket.receive({ type: 'idle-check' })
        for (let i = 0; i < 5; i++) await Promise.resolve()
        return frames.some(f => f.type === 'idle')
    }
    expect(await asked()).toBe(true)
    // Edits that could not be saved would be lost with the page.
    mocks.flush.mockResolvedValueOnce(false)
    expect(await asked()).toBe(false)

    let finish!: (ok: boolean) => void
    mocks.generate.mockReturnValueOnce(new Promise(resolve => { finish = resolve }))
    socket.receive(send)
    await vi.waitFor(() => expect(mocks.generate).toHaveBeenCalled())
    expect(await asked()).toBe(false)
    finish(true)
    await vi.waitFor(async () => expect(await asked()).toBe(true))

    vi.useFakeTimers({ toFake: ['Date'] })
    try {
        const end = beginPluginWork('nativeFetch')!
        expect(await asked()).toBe(false)
        end()
        expect(await asked()).toBe(false)
        vi.setSystemTime(Date.now() + 61_000)
        expect(await asked()).toBe(true)
        expect(frames.find(f => f.type === 'idle').sinceWorkMs).toBe(61_000)
    } finally {
        vi.useRealTimers()
    }
})

describe('the next job waits for the plugins that go on after a reply', () => {
    let clock = Date.now()
    const second = 1000, settle = () => new Promise(resolve => setTimeout(resolve, 450))
    const state = (jobId: string) => frames.filter(f => f.type === 'job' && f.jobId === jobId).at(-1)?.state
    const ask = (jobId: string, chatId: string) => socket.receive({ ...send, jobId, chatId })
    const pass = (ms: number) => vi.setSystemTime(Date.now() + ms)
    beforeEach(async () => {
        vi.useFakeTimers({ toFake: ['Date'] })
        const room = (id: string) => ({ id, message: [], _placeholder: false })
        db.characters[0].chats = [room('a'), room('b')]
        mocks.fetchChat.mockImplementation(async (_chaId: string, _index: number, id: string) => ({ chat: room(id), deltaBase: null }))
        mocks.generate.mockImplementation(async (_idx, options) => { options.onOutputMessage('reply'); return true })
        mocks.output.add(() => {})
        // Later than anything the tests before this one did.
        vi.setSystemTime(clock += 24 * 60 * 60 * second)
    })
    afterEach(() => { vi.useRealTimers() })
    async function firstDone() {
        ask('first', 'a')
        await vi.waitFor(() => expect(state('first')).toBe('done'))
    }

    test('until their requests, with short pauses between them, have ended', async () => {
        await firstDone()
        ask('other', 'b')
        pass(41 * second)
        const model = beginPluginWork('runLLMModel')!
        pass(150 * second)
        await settle()
        expect(state('other')).toBeUndefined()
        model()
        pass(8 * second)
        const image = beginPluginWork('nativeFetch')!
        pass(6 * second)
        image()
        pass(14 * second)
        await settle()
        expect(state('other')).toBeUndefined()
        pass(2 * second)
        await vi.waitFor(() => expect(state('other')).toBe('done'))
    })

    test('for a minute when they make none, and not at all without such plugins', async () => {
        await firstDone()
        ask('other', 'b')
        pass(58 * second)
        await settle()
        expect(state('other')).toBeUndefined()
        pass(3 * second)
        await vi.waitFor(() => expect(state('other')).toBe('done'))
        mocks.output.clear()
        ask('back', 'a')
        await vi.waitFor(() => expect(state('back')).toBe('done'))
        ask('again', 'a')
        await vi.waitFor(() => expect(state('again')).toBe('done'))
    })

    test('never longer than ten minutes, nor for a request from before that reply', async () => {
        const old = beginPluginWork('nativeFetch')!
        pass(second)
        await firstDone()
        ask('other', 'b')
        pass(61 * second)
        await vi.waitFor(() => expect(state('other')).toBe('done'))
        const stuck = beginPluginWork('nativeFetch')!
        ask('back', 'a')
        pass(9 * 60 * second)
        await settle()
        expect(state('back')).toBeUndefined()
        pass(61 * second)
        await vi.waitFor(() => expect(state('back')).toBe('done'))
        old(); stuck()
    })

    test('in the same chat too, and a waiting job can be stopped', async () => {
        await firstDone()
        ask('again', 'a')
        const image = beginPluginWork('nativeFetch')!
        pass(90 * second)
        await settle()
        expect(state('again')).toBeUndefined()
        image()
        pass(16 * second)
        await vi.waitFor(() => expect(state('again')).toBe('done'))
        ask('stopped', 'a')
        ask('other', 'b')
        await settle()
        socket.receive({ type: 'stop', jobId: 'stopped' })
        socket.receive({ type: 'stop', jobId: 'other' })
        expect(state('stopped')).toBe('aborted')
        expect(state('other')).toBe('aborted')
        expect(mocks.generate).toHaveBeenCalledTimes(2)
    })

    test('while the core follows the open chat and still answers previews', async () => {
        const char = db.characters[0]
        await firstDone()
        ask('other', 'b')
        socket.receive({ type: 'active-chat', target: { chaId: 'char', chatId: 'b' } })
        await vi.waitFor(() => expect(char.chatPage).toBe(1))
        expect(state('other')).toBeUndefined()
        socket.receive({ type: 'preview', requestId: 'look', chaId: 'char', chatId: 'a', text: '' })
        await vi.waitFor(() => expect(frames.some(f => f.type === 'preview-result')).toBe(true))
        expect(state('other')).toBeUndefined()
        pass(61 * second)
        await vi.waitFor(() => expect(state('other')).toBe('done'))
    })
})
