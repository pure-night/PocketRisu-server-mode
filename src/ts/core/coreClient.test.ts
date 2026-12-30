import { afterEach, beforeEach, expect, test, vi } from 'vitest'
import { get, writable } from 'svelte/store'
import {
    beginCorePendingSend,
    clearServerTranslationFailed,
    confirmAndDismissBatch,
    coreJobs,
    endCorePendingSend,
    isCoreChatSaveBlocked,
    isServerTranslationFailed,
    isServerCoreEnabled,
    pollCoreStatus,
    previewCurrentChat,
    send,
    sendTrigger,
    translateBody,
    startCoreClient,
    stop,
    stopCoreClient,
    syncActiveChatEmotion,
    useServerTriggers,
} from './coreClient'
import { requestStatuses } from '../status/requestStatus'

const mocks = vi.hoisted(() => ({
    overlay: vi.fn(),
    flush: vi.fn(),
    reload: vi.fn(),
    notify: vi.fn(),
    fetch: vi.fn(),
    playSound: vi.fn(),
    notifyComplete: vi.fn(),
    playDeviceTts: vi.fn(),
    playAudioTts: vi.fn(),
    setEditHandler: vi.fn(),
    setHydratedHandler: vi.fn(),
    node: true,
    sessionDeactivated: false,
    db: {
        showRequestStatus: true as boolean | undefined,
        playMessage: false,
        notification: false,
        playMessageOnTranslateEnd: false,
        messageSound: 'ding',
        messageSoundVolume: 0.5,
        translateSound: 'chime',
        translateSoundVolume: 0.7,
        ttsAutoSpeech: false,
        characters: [{
            chaId: 'char',
            name: 'Alice',
            chatPage: 0,
            viewScreen: 'none' as string,
            ttsMode: 'none' as string,
            ttsSpeech: '',
            chats: [
                { id: 'chat', message: [] as Array<{ role: string, data: string }> },
                { id: 'chat-2', message: [] as Array<{ role: string, data: string }> },
            ],
            reloadKeys: 0,
        }, {
            chaId: 'char-2',
            name: 'Bob',
            chatPage: 0,
            viewScreen: 'none' as string,
            ttsMode: 'openai' as string,
            ttsSpeech: '',
            chats: [
                { id: 'chat-b1', message: [] as Array<{ role: string, data: string }> },
            ],
            reloadKeys: 0,
        }],
    },
}))
const charEmotionStore = writable<Record<string, [string, string, number][]>>({})
const selectedCharStore = writable<number>(0)
const chatDeselectedStore = writable<boolean>(false)
vi.mock('../platform', () => ({ get isNodeServer() { return mocks.node } }))
vi.mock('../../lang', () => ({ language: {
    archiveSaveFailed: 'not saved', coreChatSyncFailed: 'retrying', coreJobInterrupted: 'interrupted',
    coreUnavailable: 'not connected', coreInputCancelled: 'cancelled',
} }))
vi.mock('../plugins/pluginStorageStore', () => ({}))
const loadedStore = writable(true)
vi.mock('../stores.svelte', () => ({
    get CharEmotion() { return charEmotionStore },
    get selectedCharID() { return selectedCharStore },
    get chatDeselected() { return chatDeselectedStore },
    get loadedStore() { return loadedStore },
    claimLoadingOverlay: mocks.overlay,
    selIdState: { selId: 0 },
    DBState: { get db() { return mocks.db } },
}))
vi.mock('../process/tts', () => ({
    isDeviceSynthesisTTSMode: (mode: string) => mode === 'webspeech' || mode === 'vits',
    playDeviceSynthesizedTTS: mocks.playDeviceTts,
    playSynthesizedAudio: mocks.playAudioTts,
}))
vi.mock('../alert', () => ({ notifyError: mocks.notify }))
vi.mock('../notificationSound', () => ({
    playNotificationSound: mocks.playSound,
    notifyGenerationComplete: mocks.notifyComplete,
}))
vi.mock('../globalApi.svelte', () => ({
    flushSaves: mocks.flush,
    forageStorage: { createAuth: async () => '' },
    isSessionDeactivated: () => mocks.sessionDeactivated,
}))
vi.mock('../storage/database.svelte', () => ({
    getDatabase: () => mocks.db,
}))
vi.mock('../storage/chatStorage', () => ({
    reloadChatFromServer: mocks.reload, setCoreChatSaveBlocker: vi.fn(), setCoreBlockedEditHandler: mocks.setEditHandler, setChatHydratedHandler: mocks.setHydratedHandler, isHydrating: () => false,
}))

const job = { jobId: 'job', chaId: 'char', chatId: 'chat' }
async function poll(jobs: object[], revision = 'first') {
    mocks.fetch.mockResolvedValueOnce(Response.json({
        connected: true, jobs, chatChanges: [{ chaId: 'char', chatId: 'chat', revision }],
    }))
    expect(await pollCoreStatus({ skipStreamStart: true })).toBe(true)
}

beforeEach(() => {
    vi.resetAllMocks()
    mocks.node = true
    mocks.sessionDeactivated = false
    mocks.db.showRequestStatus = true
    mocks.db.playMessage = false
    mocks.db.notification = false
    mocks.db.playMessageOnTranslateEnd = false
    mocks.db.ttsAutoSpeech = false
    mocks.db.characters[0].chatPage = 0
    mocks.db.characters[0].viewScreen = 'none'
    mocks.db.characters[0].ttsMode = 'none'
    mocks.db.characters[0].chats[0].message = []
    mocks.db.characters[0].chats[1].message = []
    mocks.db.characters[1].chatPage = 0
    mocks.db.characters[1].ttsMode = 'openai'
    mocks.db.characters[1].chats[0].message = []
    charEmotionStore.set({})
    selectedCharStore.set(0)
    chatDeselectedStore.set(false)
    requestStatuses.set(new Map())
    vi.stubGlobal('fetch', mocks.fetch)
    mocks.flush.mockResolvedValue(true)
    mocks.reload.mockResolvedValue({})
})
afterEach(() => {
    stopCoreClient()
    localStorage.clear()
    vi.unstubAllGlobals()
})

test('edits made while the core works on a chat reach the core before this copy reloads', async () => {
    const chat = mocks.db.characters[0].chats[0] as any
    chat.message = [{ role: 'user', data: 'hi', chatId: 'a' }, { role: 'char', data: 'old', chatId: 'b' }]
    chat.note = ''
    let jobState = 'started'
    mocks.fetch.mockImplementation(async (url: string) => {
        if (url === '/api/core/chat-edit') return Response.json({ ok: true })
        if (url === '/api/core/events') return new Promise(() => {})
        return Response.json({ connected: true, jobs: [{ ...job, state: jobState }], chatChanges: [] })
    })
    startCoreClient()
    await vi.waitFor(() => expect(get(coreJobs).has('chat')).toBe(true))
    const onEdit = mocks.setEditHandler.mock.calls.find((call) => call[0])![0]

    chat.message[1].data = 'edited'
    chat.note = 'remember this'
    onEdit('char', 'chat')
    jobState = 'done'
    await pollCoreStatus({ skipStreamStart: true })
    await vi.waitFor(() => expect(mocks.reload).toHaveBeenCalled())

    const edits = mocks.fetch.mock.calls.filter((call) => call[0] === '/api/core/chat-edit')
    expect(edits).toHaveLength(1)
    expect(JSON.parse(edits[0][1].body)).toEqual({ chaId: 'char', chatId: 'chat', ops: [
        { kind: 'message', id: 'b', index: 1, role: 'char', data: 'old', patch: [{ op: 'replace', path: '/data', value: 'edited' }] },
        { kind: 'chat', patch: [{ op: 'replace', path: '/note', value: 'remember this' }] },
    ] })
    const sentAt = mocks.fetch.mock.invocationCallOrder[mocks.fetch.mock.calls.indexOf(edits[0])]
    expect(mocks.reload.mock.invocationCallOrder[0]).toBeGreaterThan(sentAt)
    delete chat.note
})

test('a disconnected Node client never falls through to local Lua; standalone stays local', async () => {
    expect(useServerTriggers()).toBe(true)
    mocks.fetch.mockResolvedValueOnce(Response.json({ connected: false }))
    await expect(sendTrigger('char', 'chat', { kind: 'button', key: 'start' })).rejects.toThrow('not connected')
    expect(mocks.flush).not.toHaveBeenCalled()
    mocks.node = false
    expect(useServerTriggers()).toBe(false)
})

test.each([false, true])('server preview sends no input and creates no local generation (messages=%s)', async messagesOnly => {
    await poll([])
    mocks.fetch.mockClear()
    const prompt = messagesOnly ? [{ role: 'user', content: 'saved' }] : { model: 'example' }
    mocks.fetch.mockResolvedValueOnce(Response.json({ ok: true, prompt }))
    expect(await previewCurrentChat(messagesOnly)).toEqual(messagesOnly
        ? { kind: 'messages', messages: prompt } : { kind: 'body', prompt })
    expect(mocks.flush).toHaveBeenCalledOnce()
    expect(mocks.fetch).toHaveBeenCalledOnce()
    expect(mocks.fetch.mock.calls[0][0]).toBe('/api/core/preview')
    expect(JSON.parse(mocks.fetch.mock.calls[0][1].body)).toEqual({ chaId: 'char', chatId: 'chat', messagesOnly })
    expect(get(coreJobs).size).toBe(0)
})

test('identical concurrent retranslations share one request, never a chat send', async () => {
    await poll([])
    mocks.fetch.mockClear()
    mocks.fetch.mockResolvedValueOnce(Response.json({ translation: '안녕', fresh: true }))
    const target = { chaId: 'char', chatId: 'chat', messageId: 'reply', index: 3 }
    const first = translateBody(target, 'hello', true)
    expect(translateBody(target, 'hello', true)).toBe(first)
    expect(await first).toEqual({ value: '안녕', fresh: true })
    expect(mocks.fetch).toHaveBeenCalledOnce()
    expect(mocks.fetch.mock.calls[0][0]).toBe('/api/core/translate-body')
    expect(JSON.parse(mocks.fetch.mock.calls[0][1].body)).toEqual({ ...target, text: 'hello', regenerate: true })
    expect(get(coreJobs).size).toBe(0)
})

test('manual triggers remain busy without offering a generation stop after reconnect', async () => {
    await poll([])
    mocks.fetch.mockResolvedValueOnce(Response.json({ jobId: 'manual' }))
    await sendTrigger('char', 'chat', { kind: 'manual', key: 'run' })
    expect(get(coreJobs).get('chat')?.manualTrigger).toBe(true)
    await poll([{ jobId: 'manual', chaId: 'char', chatId: 'chat', mode: 'trigger', manualTrigger: true, state: 'started' }])
    expect(get(coreJobs).get('chat')?.manualTrigger).toBe(true)
})

test('a connected form keeps the original chat, action and repeated field values', async () => {
    await poll([])
    const trigger = { kind: 'form' as const, key: 'submit', data: { choice: ['a', 'b'] } }
    mocks.fetch.mockResolvedValueOnce(Response.json({ jobId: 'form' }))
    await sendTrigger('char', 'chat', trigger)
    expect(JSON.parse(mocks.fetch.mock.calls.at(-1)![1].body)).toMatchObject({ chaId: 'char', chatId: 'chat', mode: 'trigger', trigger })
})

test('an explicit input cancellation never returns a successful submission', async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json({ jobId: 'job', state: 'aborted' }, { status: 409 }))
    await expect(send('char', 'chat', 'hello')).rejects.toMatchObject({ name: 'AbortError' })
    expect(get(coreJobs).size).toBe(0)
})

test('failed flush keeps the reroll draft and does not send or reload', async () => {
    beginCorePendingSend('chat')
    mocks.flush.mockResolvedValue(false)
    await expect(send('char', 'chat', '', 'reroll')).rejects.toThrow('not saved')
    expect(isCoreChatSaveBlocked('chat')).toBe(true)
    endCorePendingSend('chat')
    expect(mocks.fetch).not.toHaveBeenCalled()
    expect(mocks.reload).not.toHaveBeenCalled()
})

test('a missed post-processing update retries on the next poll without saving the stale chat', async () => {
    await poll([])
    mocks.reload.mockResolvedValueOnce(null)
    await poll([], 'late-image')
    expect(isCoreChatSaveBlocked('chat')).toBe(true)
    expect(mocks.notify).toHaveBeenCalledWith('retrying')
    await poll([], 'late-image')
    expect(isCoreChatSaveBlocked('chat')).toBe(false)
    await poll([], 'late-image')
    expect(mocks.reload).toHaveBeenCalledTimes(2)
})

test('on reopening, report only a previously observed failure, once', async () => {
    await poll([{ ...job, state: 'started' }])
    stopCoreClient()
    const history = [{ ...job, state: 'error', error: 'failed while away' },
        { ...job, jobId: 'old', state: 'error', error: 'unrelated' }]
    await poll(history)
    await poll(history)
    expect(mocks.notify).toHaveBeenCalledExactlyOnceWith('failed while away')
    expect(mocks.reload).toHaveBeenCalledOnce()
})

test('a restart with no remaining history reports an unconfirmed job just once', async () => {
    await poll([{ ...job, state: 'started' }])
    stopCoreClient()
    await poll([])
    await poll([])
    expect(mocks.notify).toHaveBeenCalledExactlyOnceWith('interrupted')
})

test('a rejected draft write prevents dispatch', async () => {
    const draft = { submissionId: 'draft', ready: Promise.reject(new Error('draft write failed')) }
    await expect(send('char', 'chat', 'hello', 'send', undefined, draft)).rejects.toThrow('draft write failed')
    expect(mocks.fetch).not.toHaveBeenCalled()
})

test.each(['done', 'error'])('a delayed POST still retrieves a job already finished in status (%s)', async state => {
    let reply!: (response: Response) => void
    mocks.fetch.mockReturnValueOnce(new Promise<Response>(resolve => { reply = resolve }))
    const sending = send('char', 'chat', 'hello')
    await vi.waitFor(() => expect(mocks.fetch).toHaveBeenCalledOnce())
    expect(JSON.parse(mocks.fetch.mock.calls[0][1].body).waitForInput).toBe(true)
    await poll([{ ...job, state, error: 'model failed' }])
    expect(mocks.notify).not.toHaveBeenCalled()
    reply(Response.json({ jobId: job.jobId }))
    await sending
    expect(get(coreJobs).size).toBe(0)
    expect(mocks.reload).toHaveBeenCalledOnce()
    if (state === 'error') expect(mocks.notify).toHaveBeenCalledExactlyOnceWith('model failed')
    else expect(mocks.notify).not.toHaveBeenCalled()
})

function openMockSse() {
    let push!: (ev: object) => void
    let close!: () => void
    const encoder = new TextEncoder()
    const stream = new ReadableStream<Uint8Array>({
        start(controller) {
            push = (ev) => controller.enqueue(encoder.encode(`data: ${JSON.stringify(ev)}\n\n`))
            close = () => controller.close()
        },
    })
    return { response: new Response(stream, { status: 200, headers: { 'Content-Type': 'text/event-stream' } }), push, close }
}

async function startPreviewClient() {
    const sse = openMockSse()
    mocks.fetch.mockImplementation(async (url: string) => url === '/api/core/events' ? sse.response
        : Response.json({ connected: true, jobs: [], chatChanges: [] }))
    startCoreClient()
    await vi.waitFor(() => expect(mocks.fetch.mock.calls.some(c => c[0] === '/api/core/events')).toBe(true))
    return sse
}

test.each([
    ['send', false, ['hi', 'old', 'reply']],
    ['reroll', false, ['hi', 'reply']],
    ['continue', true, ['hi', 'old', 'reply']],
    ['continue', false, ['hi', 'reply']],
] as const)('a complete %s preview survives hydration (separate=%s) without sending it as an edit', async (mode, separate, expected) => {
    const chats = mocks.db.characters[0].chats
    const previous = chats[0]
    const sse = await startPreviewClient()
    try {
        chats[0] = { id: 'chat', _placeholder: true, message: [] } as any
        sse.push({ type: 'job', ...job, mode, state: 'started', stage: 3 })
        sse.push({ type: 'stream', ...job, text: 'rep', separateContinuation: separate })
        sse.push({ type: 'stream', ...job, from: 3, append: 'ly', complete: true, separateContinuation: separate })
        // A later stage event fences both stream events.
        sse.push({ type: 'job', ...job, mode, state: 'started', stage: 4 })
        await vi.waitFor(() => expect(get(coreJobs).get('chat')?.stage).toBe(4))
        const hydrate = mocks.setHydratedHandler.mock.calls.find(c => c[0])![0]
        for (let i = 0; i < 2; i++) {
            chats[0] = { id: 'chat', message: [
                { role: 'user', data: 'hi', chatId: 'a' }, { role: 'char', data: 'old', chatId: 'b' },
            ] } as any
            hydrate('char', 'chat')
            expect(chats[0].message.map(m => m.data)).toEqual(expected)
            expect(chats[0]).toMatchObject({ isStreaming: true, streamComplete: true })
            expect(isCoreChatSaveBlocked('chat')).toBe(true)
        }
        chats[0].message[0].data = 'edited'
        mocks.reload.mockImplementation(async () => chats[0] = { id: 'chat', message: [
            { role: 'user', data: 'edited' }, { role: 'char', data: 'final' },
        ] })
        sse.push({ type: 'chat-updated', ...job, origin: 'core', revision: 'saved' })
        await vi.waitFor(() => expect(chats[0].message.map(m => m.data)).toEqual(['edited', 'final']))
        const edits = mocks.fetch.mock.calls.filter(c => c[0] === '/api/core/chat-edit')
        expect(edits).toHaveLength(1)
        expect(JSON.parse(edits[0][1].body).ops).toEqual([
            { kind: 'message', id: 'a', index: 0, role: 'user', data: 'hi', patch: [{ op: 'replace', path: '/data', value: 'edited' }] },
        ])
        sse.push({ type: 'job', ...job, mode, state: 'done', revision: 'saved' })
        await vi.waitFor(() => expect(isCoreChatSaveBlocked('chat')).toBe(false))
        expect(mocks.reload).toHaveBeenCalledOnce()
    } finally {
        chats[0] = previous
    }
})

test('a stream arriving before its job waits for that job and is applied once', async () => {
    const sse = await startPreviewClient()
    const messages = mocks.db.characters[0].chats[0].message
    sse.push({ type: 'stream', ...job, text: 'reply', complete: true })
    sse.push({ type: 'job', ...job, state: 'started', mode: 'send' })
    sse.push({ type: 'job', ...job, state: 'started', mode: 'send', stage: 4 })
    await vi.waitFor(() => expect(get(coreJobs).get('chat')?.stage).toBe(4))
    expect(messages.map(m => m.data)).toEqual(['reply'])
})

test('status catching up to the input revision keeps the preview, a later save retires it', async () => {
    const chats = mocks.db.characters[0].chats
    const original = chats[0]
    const sse = await startPreviewClient()
    const running = { ...job, mode: 'send', state: 'started' }
    try {
        sse.push({ type: 'job', ...running, revision: 'input' })
        sse.push({ type: 'stream', ...job, text: 'preview', complete: true })
        await vi.waitFor(() => expect(chats[0].message.at(-1)?.data).toBe('preview'))
        const saved = [{ role: 'user', data: 'question' }]
        mocks.reload.mockImplementation(async () => chats[0] = { id: 'chat', message: [...saved] })
        await poll([running], 'input')
        await vi.waitFor(() => expect(chats[0].message.map(m => m.data)).toEqual(['question', 'preview']))
        saved.push({ role: 'char', data: 'final' })
        await poll([running], 'output')
        await vi.waitFor(() => expect(chats[0].message.map(m => m.data)).toEqual(['question', 'final']))
    } finally {
        chats[0] = original
    }
})

test('a stream received during input sync is restored after the older copy lands', async () => {
    const chats = mocks.db.characters[0].chats
    const previous = chats[0]
    const sse = await startPreviewClient()
    let release = () => {}
    mocks.reload.mockImplementation(async () => {
        await new Promise<void>(resolve => { release = resolve })
        return chats[0] = { id: 'chat', message: [{ role: 'user', data: 'question' }] }
    })
    try {
        sse.push({ type: 'job', ...job, state: 'started', mode: 'send' })
        sse.push({ type: 'chat-updated', ...job, revision: 'input' })
        await vi.waitFor(() => expect(mocks.reload).toHaveBeenCalledOnce())
        sse.push({ type: 'stream', ...job, text: 'reply', complete: true })
        await vi.waitFor(() => expect(chats[0].message.at(-1)?.data).toBe('reply'))
        release()
        await vi.waitFor(() => expect(chats[0].message.map(m => m.data)).toEqual(['question', 'reply']))
    } finally {
        chats[0] = previous
    }
})

test.each([true, false])('continuation stream and deltas respect the server target (separate=%s)', async separate => {
    const sse = openMockSse()
    const messages = mocks.db.characters[0].chats[0].message
    messages.push({ role: 'char', data: 'original' })
    mocks.fetch.mockImplementation(async (url: string) => url === '/api/core/events' ? sse.response
        : Response.json({ connected: true, jobs: [], chatChanges: [] }))
    startCoreClient()
    await vi.waitFor(() => expect(mocks.fetch.mock.calls.some(c => c[0] === '/api/core/events')).toBe(true))
    sse.push({ type: 'job', ...job, mode: 'continue', state: 'started' })
    const stream = { type: 'stream', ...job, separateContinuation: separate }
    sse.push({ ...stream, text: 'new' })
    sse.push({ ...stream, from: 3, append: ' text' })
    await vi.waitFor(() => expect(messages.map(m => m.data)).toEqual(separate ? ['original', 'new text'] : ['new text']))
})

test('the preview is marked complete when the server says so, and not when the reply goes on', async () => {
    const sse = openMockSse()
    const chat = mocks.db.characters[0].chats[0] as any
    mocks.fetch.mockImplementation(async (url: string) => url === '/api/core/events' ? sse.response
        : Response.json({ connected: true, jobs: [], chatChanges: [] }))
    startCoreClient()
    await vi.waitFor(() => expect(mocks.fetch.mock.calls.some(c => c[0] === '/api/core/events')).toBe(true))
    sse.push({ type: 'job', ...job, mode: 'send', state: 'started' })
    sse.push({ type: 'stream', ...job, text: 'new' })
    await vi.waitFor(() => expect(chat.message.at(-1)?.data).toBe('new'))
    expect(chat).toMatchObject({ isStreaming: true, streamComplete: false })
    sse.push({ type: 'stream', ...job, from: 3, append: '', complete: true })
    await vi.waitFor(() => expect(chat).toMatchObject({ isStreaming: true, streamComplete: true }))
    sse.push({ type: 'stream', ...job, from: 3, append: ' text' })
    await vi.waitFor(() => expect(chat).toMatchObject({ isStreaming: true, streamComplete: false }))
    expect(chat.message.at(-1).data).toBe('new text')
})

test.each(['after', 'during'])('a reroll keeps the old reply hidden when the chat reloads %s its start, never the new one', async order => {
    const sse = openMockSse()
    const chat = mocks.db.characters[0].chats[0] as any
    const old = () => [{ role: 'user', data: 'hi', chatId: 'a' }, { role: 'char', data: 'old', chatId: 'b' }]
    const shown = () => chat.message.map((m: { data: string }) => m.data)
    let server = old()
    let release = () => {}
    chat.message = old()
    mocks.reload.mockImplementation(async () => {
        await new Promise<void>(resolve => { release = resolve })
        chat.message = server
        return {}
    })
    const reload = async () => {
        const calls = mocks.reload.mock.calls.length
        sse.push({ type: 'chat-updated', chaId: 'char', chatId: 'chat', revision: `r${calls}` })
        await vi.waitFor(() => expect(mocks.reload).toHaveBeenCalledTimes(calls + 1))
    }
    const settled = () => vi.waitFor(() => expect(chat.message).toBe(server))
    mocks.fetch.mockImplementation(async (url: string) => url === '/api/core/events' ? sse.response
        : Response.json({ connected: true, jobs: [], chatChanges: [] }))
    startCoreClient()
    await vi.waitFor(() => expect(mocks.fetch.mock.calls.some(c => c[0] === '/api/core/events')).toBe(true))

    const start = () => sse.push({ type: 'job', ...job, mode: 'reroll', state: 'queued' })
    if (order === 'after') {
        start()
        await vi.waitFor(() => expect(shown()).toEqual(['hi']))
        await reload()
    } else {
        await reload()
        start()
        await vi.waitFor(() => expect(get(coreJobs).has('chat')).toBe(true))
    }
    release()
    await settled()
    await vi.waitFor(() => expect(shown()).toEqual(['hi']))
    expect(isCoreChatSaveBlocked('chat')).toBe(true)

    server = [...old().slice(0, 1), { role: 'char', data: 'new', chatId: 'c' }]
    await reload()
    release()
    await settled()
    await new Promise(resolve => setTimeout(resolve, 20))
    expect(shown()).toEqual(['hi', 'new'])
})

test.each([[3, ['hi']], [4, ['hi', 'old']]])('a chat loaded during a reroll hides the old reply before the last stage (stage %i)', async (stage, expected) => {
    const sse = openMockSse()
    const chat = mocks.db.characters[0].chats[0] as any
    chat._placeholder = true
    mocks.fetch.mockImplementation(async (url: string) => url === '/api/core/events' ? sse.response
        : Response.json({ connected: true, jobs: [], chatChanges: [] }))
    startCoreClient()
    await vi.waitFor(() => expect(mocks.fetch.mock.calls.some(c => c[0] === '/api/core/events')).toBe(true))
    sse.push({ type: 'job', ...job, mode: 'reroll', state: 'started', stage })
    await vi.waitFor(() => expect(get(coreJobs).has('chat')).toBe(true))

    delete chat._placeholder
    chat.message = [{ role: 'user', data: 'hi', chatId: 'a' }, { role: 'char', data: 'old', chatId: 'b' }]
    mocks.setHydratedHandler.mock.calls.find((call) => call[0])![0]('char', 'chat')
    expect(chat.message.map((m: { data: string }) => m.data)).toEqual(expected)
})

test('mirrors live request-status over SSE, respects showRequestStatus=false, and cleans up on job end or disconnect', async () => {
    const sse = openMockSse()
    let connected = true
    mocks.fetch.mockImplementation(async (url: string) => {
        if (url === '/api/core/events') return sse.response
        return Response.json(connected
            ? { connected: true, jobs: [], chatChanges: [], requestStatuses: [] }
            : { connected: false })
    })
    startCoreClient()
    await vi.waitFor(() => expect(mocks.fetch.mock.calls.some(c => c[0] === '/api/core/events')).toBe(true))

    sse.push({
        type: 'request-status',
        serverNow: 1000,
        entry: {
            id: 'rs-live', kind: 'main', label: 'Claude', chatId: 'chat',
            phase: 'responding', thinkingTokens: 4, responseTokens: 20, tokPerSec: 15,
            startedAt: 800, lastChunkAt: 950, retryAttempt: 1,
            badges: [{ key: 'cache', text: 'hit 6k' }],
        },
    })
    await vi.waitFor(() => expect(get(requestStatuses).get('rs-live')).toMatchObject({
        label: 'Claude', responseTokens: 20, tokPerSec: 15, retryAttempt: 1,
        badges: [{ key: 'cache', text: 'hit 6k' }],
    }))

    // Job completion removes any orphaned non-terminal status for that chat.
    sse.push({ type: 'job', jobId: 'j-end', chaId: 'char', chatId: 'chat', state: 'aborted' })
    await vi.waitFor(() => expect(get(requestStatuses).has('rs-live')).toBe(false))

    // showRequestStatus === false suppresses mirroring.
    mocks.db.showRequestStatus = false
    sse.push({
        type: 'request-status',
        serverNow: 2000,
        entry: { id: 'rs-hidden', kind: 'main', label: 'Hidden', chatId: 'chat', phase: 'thinking', startedAt: 1900, lastChunkAt: 2000 },
    })
    await new Promise(r => setTimeout(r, 10))
    expect(get(requestStatuses).has('rs-hidden')).toBe(false)

    // Disconnect status clears any lingering remote statuses.
    mocks.db.showRequestStatus = true
    sse.push({
        type: 'request-status',
        serverNow: 3000,
        entry: { id: 'rs-disc', kind: 'main', label: 'Disc', chatId: 'chat', phase: 'thinking', startedAt: 2900, lastChunkAt: 3000 },
    })
    await vi.waitFor(() => expect(get(requestStatuses).has('rs-disc')).toBe(true))
    connected = false
    expect(await pollCoreStatus({ skipStreamStart: true })).toBe(false)
    expect(get(requestStatuses).has('rs-disc')).toBe(false)
    sse.close()
})

test('plays completion sound and notification once on live generated done; skips error, abort, trigger, duplicate, and status history', async () => {
    mocks.db.playMessage = true
    mocks.db.notification = true
    mocks.reload.mockImplementation(async () => {
        mocks.db.characters[0].chats[0].message = [{ role: 'char', data: 'Final reply text' }]
        return {}
    })
    const sse = openMockSse()
    let statusJobs: object[] = []
    mocks.fetch.mockImplementation(async (url: string) => {
        if (url === '/api/core/events') return sse.response
        return Response.json({ connected: true, jobs: statusJobs, chatChanges: [], requestStatuses: [] })
    })
    startCoreClient()
    await vi.waitFor(() => expect(mocks.fetch.mock.calls.some(c => c[0] === '/api/core/events')).toBe(true))

    // Trigger, error, abort, and non-generated done must NOT play sound or notify.
    sse.push({ type: 'job', jobId: 'j-trig', chaId: 'char', chatId: 'chat', mode: 'trigger', state: 'done', generated: true })
    sse.push({ type: 'job', jobId: 'j-err', chaId: 'char', chatId: 'chat', state: 'error', error: 'fail' })
    sse.push({ type: 'job', jobId: 'j-abort', chaId: 'char', chatId: 'chat', state: 'aborted' })
    sse.push({ type: 'job', jobId: 'j-quiet', chaId: 'char', chatId: 'chat', state: 'done' })
    await new Promise(r => setTimeout(r, 20))
    expect(mocks.playSound).not.toHaveBeenCalled()
    expect(mocks.notifyComplete).not.toHaveBeenCalled()

    // Live generated done fires sound + notification exactly once even if duplicated.
    const doneEv = {
        type: 'job', jobId: 'j-ok', chaId: 'char', chatId: 'chat',
        mode: 'send', state: 'done', generated: true, elapsedMs: 3200, character: 'Alice',
    }
    sse.push(doneEv)
    sse.push(doneEv)
    await vi.waitFor(() => expect(mocks.notifyComplete).toHaveBeenCalledOnce())
    expect(mocks.playSound).toHaveBeenCalledOnce()
    expect(mocks.notifyComplete).toHaveBeenCalledWith({
        elapsedMs: 3200,
        character: 'Alice',
        body: 'Final reply text',
    })

    // Reconnect /status poll showing a past done job never replays sound or notification.
    statusJobs = [{ ...job, jobId: 'j-old', state: 'done', generated: true, elapsedMs: 1000, character: 'Alice' }]
    expect(await pollCoreStatus({ skipStreamStart: true })).toBe(true)
    expect(mocks.playSound).toHaveBeenCalledOnce()
    expect(mocks.notifyComplete).toHaveBeenCalledOnce()
    sse.close()
})

test('slow /api/core/status poll does not overwrite newer SSE progress or terminal status while still reconciling jobs', async () => {
    const sse = openMockSse()
    let resolveSlowStatus!: (res: Response) => void
    let statusCalls = 0
    mocks.fetch.mockImplementation((url: string) => {
        if (url === '/api/core/events') return Promise.resolve(sse.response)
        statusCalls++
        if (statusCalls === 1) {
            return Promise.resolve(Response.json({ connected: true, jobs: [], chatChanges: [], requestStatuses: [] }))
        }
        return new Promise<Response>((resolve) => { resolveSlowStatus = resolve })
    })
    startCoreClient()
    await vi.waitFor(() => expect(mocks.fetch.mock.calls.some(c => c[0] === '/api/core/events')).toBe(true))

    // Start a slow /status poll.
    const pollPromise = pollCoreStatus({ skipStreamStart: true })

    // While the poll is in flight, SSE delivers newer live progress, a terminal transition,
    // a removal, and a brand-new status.
    sse.push({
        type: 'request-status',
        serverNow: 2000,
        entry: {
            id: 'rs-progress', kind: 'main', label: 'Model A', chatId: 'chat',
            phase: 'responding', responseTokens: 50, tokPerSec: 25, startedAt: 1000, lastChunkAt: 1950,
        },
    })
    sse.push({
        type: 'request-status',
        serverNow: 2100,
        entry: {
            id: 'rs-done', kind: 'main', label: 'Model B', chatId: 'chat-2',
            phase: 'done', responseTokens: 30, tokPerSec: 0, startedAt: 1000, lastChunkAt: 2050, endedAt: 2100,
        },
    })
    sse.push({
        type: 'request-status',
        serverNow: 2150,
        removed: 'rs-removed',
    })
    sse.push({
        type: 'request-status',
        serverNow: 2200,
        entry: {
            id: 'rs-new', kind: 'translate', label: 'Translate',
            phase: 'connecting', responseTokens: 0, tokPerSec: 0, startedAt: 2200, lastChunkAt: 2200,
        },
    })
    await vi.waitFor(() => expect(get(requestStatuses).get('rs-new')?.phase).toBe('connecting'))

    // Resolve the slow poll with older snapshots and an active job that must still be reconciled.
    resolveSlowStatus(Response.json({
        connected: true,
        jobs: [{ ...job, jobId: 'j-polled', state: 'started', stage: 2 }],
        chatChanges: [],
        requestStatuses: [
            {
                serverNow: 1500,
                entry: {
                    id: 'rs-progress', kind: 'main', label: 'Model A', chatId: 'chat',
                    phase: 'responding', responseTokens: 5, tokPerSec: 10, startedAt: 1000, lastChunkAt: 1450,
                },
            },
            {
                serverNow: 1500,
                entry: {
                    id: 'rs-done', kind: 'main', label: 'Model B', chatId: 'chat-2',
                    phase: 'responding', responseTokens: 12, tokPerSec: 12, startedAt: 1000, lastChunkAt: 1450,
                },
            },
            {
                serverNow: 1500,
                entry: {
                    id: 'rs-removed', kind: 'main', label: 'Removed', chatId: 'chat-3',
                    phase: 'thinking', responseTokens: 0, tokPerSec: 0, startedAt: 1000, lastChunkAt: 1450,
                },
            },
        ],
    }))
    expect(await pollPromise).toBe(true)

    // Newer SSE progress, terminal state, removal, and brand-new entry are preserved; normal job reconciliation still succeeded.
    expect(get(requestStatuses).get('rs-progress')?.responseTokens).toBe(50)
    expect(get(requestStatuses).get('rs-done')?.phase).toBe('done')
    expect(get(requestStatuses).has('rs-removed')).toBe(false)
    expect(get(requestStatuses).get('rs-new')?.phase).toBe('connecting')
    expect(get(coreJobs).get('chat')?.jobId).toBe('j-polled')
    sse.close()
})

test('P3 emotion/imggen sync isolates rooms, rejects stale seq, dedupes identical history, and restores on reconnect', async () => {
    mocks.db.characters[0].viewScreen = 'emotion'
    const sse = openMockSse()
    mocks.fetch.mockImplementation(async (url: string) => {
        if (url === '/api/core/events') return sse.response
        return Response.json({
            connected: true,
            jobs: [],
            chatChanges: [],
            requestStatuses: [],
            emotions: [
                {
                    chaId: 'char',
                    chatId: 'chat',
                    viewScreen: 'emotion',
                    seq: 2,
                    updatedAt: 2000,
                    history: [['happy', 'assets/happy.png', 2000]],
                },
            ],
        })
    })
    startCoreClient()
    await vi.waitFor(() => expect(get(charEmotionStore)['char']).toEqual([['happy', 'assets/happy.png', 2000]]))

    // Stale seq <= 2 is rejected.
    sse.push({
        type: 'emotion',
        chaId: 'char',
        chatId: 'chat',
        viewScreen: 'emotion',
        seq: 1,
        updatedAt: 1000,
        history: [['sad', 'assets/sad.png', 1000]],
    })
    await new Promise(r => setTimeout(r, 15))
    expect(get(charEmotionStore)['char']).toEqual([['happy', 'assets/happy.png', 2000]])

    // Wrong room or mismatched viewScreen does not overwrite current room.
    sse.push({
        type: 'emotion',
        chaId: 'char',
        chatId: 'chat-2',
        viewScreen: 'emotion',
        seq: 3,
        updatedAt: 3000,
        history: [['angry', 'assets/angry.png', 3000]],
    })
    sse.push({
        type: 'emotion',
        chaId: 'char',
        chatId: 'chat',
        viewScreen: 'imggen',
        seq: 4,
        updatedAt: 4000,
        history: [['imggen', 'cache/viewscreen-imggen/abc.png', 4000]],
    })
    await new Promise(r => setTimeout(r, 15))
    expect(get(charEmotionStore)['char']).toEqual([['happy', 'assets/happy.png', 2000]])

    // Switching to chat-2 applies chat-2's synced emotion; switching back clears or restores properly.
    mocks.db.characters[0].chatPage = 1
    syncActiveChatEmotion()
    expect(get(charEmotionStore)['char']).toEqual([['angry', 'assets/angry.png', 3000]])

    // Identical update does not trigger a redundant CharEmotion store write.
    let writes = 0
    const unsub = charEmotionStore.subscribe(() => { writes++ })
    writes = 0
    syncActiveChatEmotion()
    expect(writes).toBe(0)
    unsub()

    sse.close()
})

test('P3 live auto TTS plays device and external audio once, respects disabled setting, and reports fetch errors', async () => {
    mocks.db.ttsAutoSpeech = true
    mocks.db.characters[0].ttsMode = 'webspeech'
    const sse = openMockSse()
    mocks.fetch.mockImplementation(async (url: string) => {
        if (url === '/api/core/events') return sse.response
        if (url === '/api/core/tts/clip-1') {
            return new Response(new Uint8Array([1, 2, 3, 4]), {
                status: 200,
                headers: { 'content-type': 'audio/mpeg' },
            })
        }
        if (url === '/api/core/tts/clip-missing') {
            return new Response('gone', { status: 404 })
        }
        return Response.json({ connected: true, jobs: [], chatChanges: [], requestStatuses: [], emotions: [] })
    })
    startCoreClient()
    await vi.waitFor(() => expect(mocks.fetch.mock.calls.some(c => c[0] === '/api/core/events')).toBe(true))

    // Device synthesis event plays once even if duplicated by id.
    const devEv = {
        type: 'tts',
        id: 'tts-dev-1',
        kind: 'device',
        chaId: 'char',
        chatId: 'chat',
        ttsMode: 'webspeech',
        text: 'Hello from device',
        voice: 'Google US',
    }
    sse.push(devEv)
    sse.push(devEv)
    await vi.waitFor(() => expect(mocks.playDeviceTts).toHaveBeenCalledOnce())
    expect(mocks.playDeviceTts).toHaveBeenCalledWith(mocks.db.characters[0], 'webspeech', 'Hello from device', 'Google US', expect.any(Function))
    const maySpeak = mocks.playDeviceTts.mock.calls[0][4]
    expect(maySpeak()).toBe(true)

    // External audio clip fetches once and plays via playSynthesizedAudio.
    mocks.db.characters[0].ttsMode = 'openai'
    sse.push({
        type: 'tts',
        id: 'tts-aud-1',
        kind: 'audio',
        chaId: 'char',
        chatId: 'chat',
        ttsMode: 'openai',
        audioUrl: '/api/core/tts/clip-1',
        mimeType: 'audio/mpeg',
        volume: 0.8,
    })
    await vi.waitFor(() => expect(mocks.playAudioTts).toHaveBeenCalledOnce())
    expect(mocks.playAudioTts.mock.calls[0][1]).toBe('audio/mpeg')
    expect(mocks.playAudioTts.mock.calls[0][2]).toBe(0.8)
    expect(maySpeak()).toBe(false)
    const mayPlay = mocks.playAudioTts.mock.calls[0][3]
    expect(mayPlay()).toBe(true)
    mocks.db.characters[0].chatPage = 1
    expect(mayPlay()).toBe(false)
    mocks.db.characters[0].chatPage = 0
    chatDeselectedStore.set(true)
    expect(mayPlay()).toBe(false)
    chatDeselectedStore.set(false)

    // Missing clip reports an explicit error.
    sse.push({
        type: 'tts',
        id: 'tts-aud-404',
        kind: 'audio',
        chaId: 'char',
        chatId: 'chat',
        ttsMode: 'openai',
        audioUrl: '/api/core/tts/clip-missing',
        mimeType: 'audio/mpeg',
    })
    await vi.waitFor(() => expect(mocks.notify).toHaveBeenCalledWith('TTS playback failed (HTTP 404)'))

    // Disabled ttsAutoSpeech ignores live TTS events completely.
    mocks.db.ttsAutoSpeech = false
    sse.push({
        type: 'tts',
        id: 'tts-off',
        kind: 'audio',
        chaId: 'char',
        chatId: 'chat',
        ttsMode: 'openai',
        audioUrl: '/api/core/tts/clip-1',
        mimeType: 'audio/mpeg',
    })
    await new Promise(r => setTimeout(r, 15))
    expect(mocks.playAudioTts).toHaveBeenCalledOnce()
    expect(mayPlay()).toBe(false)
    // ... except speech a script asked for ("/speak").
    sse.push({ type: 'tts', id: 'tts-asked', asked: true, kind: 'audio', chaId: 'char', chatId: 'chat', ttsMode: 'openai',
        audioUrl: '/api/core/tts/clip-1', mimeType: 'audio/mpeg' })
    await vi.waitFor(() => expect(mocks.playAudioTts).toHaveBeenCalledTimes(2))
    mocks.db.ttsAutoSpeech = true
    expect(mayPlay()).toBe(true)
    sse.close()
    await vi.waitFor(() => expect(mayPlay()).toBe(false))
})

test('P3 job completion handles translateSound, failedTranslationMessageIds, and explicit P3 errors', async () => {
    mocks.db.playMessage = false
    mocks.db.playMessageOnTranslateEnd = true
    const sse = openMockSse()
    mocks.fetch.mockImplementation(async (url: string) => {
        if (url === '/api/core/events') return sse.response
        return Response.json({ connected: true, jobs: [], chatChanges: [], requestStatuses: [], emotions: [] })
    })
    startCoreClient()
    await vi.waitFor(() => expect(mocks.fetch.mock.calls.some(c => c[0] === '/api/core/events')).toBe(true))

    sse.push({
        type: 'job',
        jobId: 'j-p3',
        chaId: 'char',
        chatId: 'chat',
        mode: 'send',
        state: 'done',
        generated: true,
        translated: true,
        elapsedMs: 1200,
        character: 'Alice',
        failedTranslationMessageIds: ['msg-fail-1'],
        translationError: 'Translator rate limit',
        emotionError: 'Emotion API error',
        ttsError: 'TTS audio relay failed',
    })
    await vi.waitFor(() => expect(mocks.playSound).toHaveBeenCalledWith('chime', 0.7))
    expect(isServerTranslationFailed('msg-fail-1')).toBe(true)
    clearServerTranslationFailed('msg-fail-1')
    expect(isServerTranslationFailed('msg-fail-1')).toBe(false)
    expect(mocks.notify).toHaveBeenCalledWith('Translator rate limit')
    expect(mocks.notify).toHaveBeenCalledWith('Emotion API error')
    expect(mocks.notify).toHaveBeenCalledWith('TTS audio relay failed')
    sse.close()
})

test('toggling showRequestStatus to false clears previously live remote statuses on poll and SSE', async () => {
    const sse = openMockSse()
    const livePayload = {
        serverNow: 4000,
        entry: {
            id: 'rs-toggle', kind: 'main', label: 'Claude', chatId: 'chat',
            phase: 'responding', responseTokens: 10, tokPerSec: 12, startedAt: 3500, lastChunkAt: 3950,
        },
    }
    mocks.fetch.mockImplementation(async (url: string) => {
        if (url === '/api/core/events') return sse.response
        return Response.json({ connected: true, jobs: [], chatChanges: [], requestStatuses: [livePayload] })
    })
    startCoreClient()
    await vi.waitFor(() => expect(get(requestStatuses).has('rs-toggle')).toBe(true))

    // Toggle off and poll: previously live remote entry must be cleared rather than kept in activeIds.
    mocks.db.showRequestStatus = false
    expect(await pollCoreStatus({ skipStreamStart: true })).toBe(true)
    expect(get(requestStatuses).has('rs-toggle')).toBe(false)

    // Re-enable, receive a live status over SSE, then toggle off and receive another SSE update: cleared immediately.
    mocks.db.showRequestStatus = true
    sse.push({ type: 'request-status', ...livePayload, entry: { ...livePayload.entry, id: 'rs-toggle-sse' } })
    await vi.waitFor(() => expect(get(requestStatuses).has('rs-toggle-sse')).toBe(true))

    mocks.db.showRequestStatus = false
    sse.push({ type: 'request-status', ...livePayload, entry: { ...livePayload.entry, id: 'rs-toggle-sse', responseTokens: 20 } })
    await vi.waitFor(() => expect(get(requestStatuses).has('rs-toggle-sse')).toBe(false))
    sse.close()
})

test('confirmAndDismissBatch requires explicit delete confirmation when a batch has a saved artifact and preserves it on cancel', async () => {
    const confirm = vi.fn()
    const dismiss = vi.fn(async () => {})
    const confirmMessage = (fileName: string) => `Delete ${fileName}?`

    const withArtifact = {
        jobId: 'batch-po-1',
        artifact: {
            artifactId: 'art-1',
            fileName: 'translated-story.po',
            bytes: 120,
            translatedCount: 2,
            totalCount: 2,
            partial: false,
            createdAt: 1000,
        },
    }

    // Cancel preserves the batch and its artifact on disk (dismiss is never called).
    confirm.mockResolvedValueOnce(false)
    const cancelled = await confirmAndDismissBatch(withArtifact, { confirm, confirmMessage, dismiss })
    expect(cancelled).toBe(false)
    expect(confirm).toHaveBeenCalledWith('Delete translated-story.po?')
    expect(dismiss).not.toHaveBeenCalled()

    // Confirm proceeds with DELETE dismissal.
    confirm.mockResolvedValueOnce(true)
    const deleted = await confirmAndDismissBatch(withArtifact, { confirm, confirmMessage, dismiss })
    expect(deleted).toBe(true)
    expect(dismiss).toHaveBeenCalledWith('batch-po-1')

    // Batches without an artifact (e.g. /multisend) dismiss directly without confirmation.
    vi.clearAllMocks()
    const dismissed = await confirmAndDismissBatch({ jobId: 'batch-ms-1' }, { confirm, confirmMessage, dismiss })
    expect(dismissed).toBe(true)
    expect(confirm).not.toHaveBeenCalled()
    expect(dismiss).toHaveBeenCalledWith('batch-ms-1')
})

test('P3 live auto TTS enforces active character/room/ttsMode, rechecks before playback after download, and blocks deactivated tabs without blocking background room playback', async () => {
    mocks.db.ttsAutoSpeech = true
    mocks.db.characters[0].ttsMode = 'openai'
    let releaseDownload!: () => void
    let downloadFetchStarted!: () => void
    const downloadStarted = new Promise<void>((resolve) => { downloadFetchStarted = resolve })
    const delayedDownload = new Promise<void>((resolve) => { releaseDownload = resolve })
    const fetchedClipUrls: string[] = []

    const sse = openMockSse()
    mocks.fetch.mockImplementation(async (url: string) => {
        if (url === '/api/core/events') return sse.response
        if (url.startsWith('/api/core/tts/')) {
            fetchedClipUrls.push(url)
            if (url === '/api/core/tts/clip-slow') {
                downloadFetchStarted()
                await delayedDownload
            }
            return new Response(new Uint8Array([5, 6, 7, 8]), {
                status: 200,
                headers: { 'content-type': 'audio/mpeg' },
            })
        }
        return Response.json({ connected: true, jobs: [], chatChanges: [], requestStatuses: [], emotions: [] })
    })
    startCoreClient()
    await vi.waitFor(() => expect(mocks.fetch.mock.calls.some(c => c[0] === '/api/core/events')).toBe(true))

    // 1) Before room change: matching active character/room/ttsMode plays, even when document is hidden (background playback allowed).
    const origVisibility = Object.getOwnPropertyDescriptor(document, 'visibilityState')
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'hidden' })
    try {
        sse.push({
            type: 'tts',
            id: 'tts-bg-ok',
            kind: 'audio',
            chaId: 'char',
            chatId: 'chat',
            ttsMode: 'openai',
            audioUrl: '/api/core/tts/clip-bg',
            mimeType: 'audio/mpeg',
        })
        await vi.waitFor(() => expect(mocks.playAudioTts).toHaveBeenCalledTimes(1))
    } finally {
        if (origVisibility) {
            Object.defineProperty(document, 'visibilityState', origVisibility)
        } else {
            delete (document as any).visibilityState
        }
    }

    // 2) Audio ttsMode mismatch is ignored without fetching.
    sse.push({
        type: 'tts',
        id: 'tts-mode-mismatch',
        kind: 'audio',
        chaId: 'char',
        chatId: 'chat',
        ttsMode: 'elevenlab',
        audioUrl: '/api/core/tts/clip-wrong-mode',
        mimeType: 'audio/mpeg',
    })

    // 3) Same character, different room (chat-2 while on chatPage=0) is ignored.
    sse.push({
        type: 'tts',
        id: 'tts-other-room',
        kind: 'audio',
        chaId: 'char',
        chatId: 'chat-2',
        ttsMode: 'openai',
        audioUrl: '/api/core/tts/clip-other-room',
        mimeType: 'audio/mpeg',
    })

    // 4) Other character (char-2 while selectedCharID=0) is ignored.
    sse.push({
        type: 'tts',
        id: 'tts-other-char',
        kind: 'audio',
        chaId: 'char-2',
        chatId: 'chat-b1',
        ttsMode: 'openai',
        audioUrl: '/api/core/tts/clip-other-char',
        mimeType: 'audio/mpeg',
    })

    // 5) Home (selectedCharID=-1 or chatDeselected=true) is ignored.
    selectedCharStore.set(-1)
    sse.push({
        type: 'tts',
        id: 'tts-home',
        kind: 'audio',
        chaId: 'char',
        chatId: 'chat',
        ttsMode: 'openai',
        audioUrl: '/api/core/tts/clip-home',
        mimeType: 'audio/mpeg',
    })
    await new Promise(r => setTimeout(r, 20))
    selectedCharStore.set(0)

    chatDeselectedStore.set(true)
    sse.push({
        type: 'tts',
        id: 'tts-deselected',
        kind: 'audio',
        chaId: 'char',
        chatId: 'chat',
        ttsMode: 'openai',
        audioUrl: '/api/core/tts/clip-deselected',
        mimeType: 'audio/mpeg',
    })
    await new Promise(r => setTimeout(r, 20))
    chatDeselectedStore.set(false)

    expect(fetchedClipUrls).toEqual(['/api/core/tts/clip-bg'])
    expect(mocks.playAudioTts).toHaveBeenCalledTimes(1)

    // 6) Switching rooms while an audio clip is downloading prevents playback upon completion.
    sse.push({
        type: 'tts',
        id: 'tts-switch-mid-download',
        kind: 'audio',
        chaId: 'char',
        chatId: 'chat',
        ttsMode: 'openai',
        audioUrl: '/api/core/tts/clip-slow',
        mimeType: 'audio/mpeg',
    })
    await downloadStarted
    // User switches to chat-2 while clip-slow is in flight
    mocks.db.characters[0].chatPage = 1
    releaseDownload()
    await new Promise(r => setTimeout(r, 20))
    expect(fetchedClipUrls).toContain('/api/core/tts/clip-slow')
    expect(mocks.playAudioTts).toHaveBeenCalledTimes(1)

    // After switching to chat-2, an event targeting chat-2 plays normally.
    sse.push({
        type: 'tts',
        id: 'tts-chat2-ok',
        kind: 'audio',
        chaId: 'char',
        chatId: 'chat-2',
        ttsMode: 'openai',
        audioUrl: '/api/core/tts/clip-chat2',
        mimeType: 'audio/mpeg',
    })
    await vi.waitFor(() => expect(mocks.playAudioTts).toHaveBeenCalledTimes(2))

    // 7) Changing ttsMode or disabling ttsAutoSpeech mid-download also blocks playback.
    let releaseSettingsDownload!: () => void
    let settingsFetchStarted!: () => void
    const settingsStarted = new Promise<void>((resolve) => { settingsFetchStarted = resolve })
    const settingsDelayed = new Promise<void>((resolve) => { releaseSettingsDownload = resolve })
    mocks.fetch.mockImplementationOnce(async (url: string) => {
        fetchedClipUrls.push(url)
        settingsFetchStarted()
        await settingsDelayed
        return new Response(new Uint8Array([9, 9]), { status: 200, headers: { 'content-type': 'audio/mpeg' } })
    })
    sse.push({
        type: 'tts',
        id: 'tts-settings-mid-download',
        kind: 'audio',
        chaId: 'char',
        chatId: 'chat-2',
        ttsMode: 'openai',
        audioUrl: '/api/core/tts/clip-settings',
        mimeType: 'audio/mpeg',
    })
    await settingsStarted
    mocks.db.characters[0].ttsMode = 'elevenlab'
    releaseSettingsDownload()
    await new Promise(r => setTimeout(r, 20))
    expect(mocks.playAudioTts).toHaveBeenCalledTimes(2)
    mocks.db.characters[0].ttsMode = 'openai'

    // 8) Deactivated tab session (via globalApi flag or risu-session-deactivated event) blocks playback.
    mocks.sessionDeactivated = true
    sse.push({
        type: 'tts',
        id: 'tts-deactivated-flag',
        kind: 'audio',
        chaId: 'char',
        chatId: 'chat-2',
        ttsMode: 'openai',
        audioUrl: '/api/core/tts/clip-deactivated-1',
        mimeType: 'audio/mpeg',
    })
    await new Promise(r => setTimeout(r, 20))
    expect(mocks.playAudioTts).toHaveBeenCalledTimes(2)

    mocks.sessionDeactivated = false
    window.dispatchEvent(new CustomEvent('risu-session-deactivated', { detail: { code: null } }))
    sse.push({
        type: 'tts',
        id: 'tts-deactivated-event',
        kind: 'audio',
        chaId: 'char',
        chatId: 'chat-2',
        ttsMode: 'openai',
        audioUrl: '/api/core/tts/clip-deactivated-2',
        mimeType: 'audio/mpeg',
    })
    await new Promise(r => setTimeout(r, 20))
    expect(mocks.playAudioTts).toHaveBeenCalledTimes(2)
    expect(mocks.notify).not.toHaveBeenCalled()
    sse.close()
})

test('the event stream carries this client\'s timezone', async () => {
    const sse = openMockSse()
    mocks.fetch.mockImplementation(async (url: string) => url === '/api/core/events' ? sse.response
        : Response.json({ connected: true, jobs: [], chatChanges: [] }))
    startCoreClient()
    await vi.waitFor(() => expect(mocks.fetch.mock.calls.some(c => c[0] === '/api/core/events')).toBe(true))
    const call = mocks.fetch.mock.calls.find(c => c[0] === '/api/core/events')!
    expect(call[1].headers['x-risu-timezone']).toBe(Intl.DateTimeFormat().resolvedOptions().timeZone)
})

test('reports use at the start and on input, at most every few minutes', async () => {
    mocks.fetch.mockImplementation(async (url: string) => {
        if (url === '/api/core/events') return new Promise(() => {})
        return Response.json({ connected: true, jobs: [], chatChanges: [] })
    })
    const reports = () => mocks.fetch.mock.calls.filter((call) => call[0] === '/api/core/activity').length
    vi.useFakeTimers({ toFake: ['Date'] })
    try {
        startCoreClient()
        await vi.waitFor(() => expect(reports()).toBe(1))
        window.dispatchEvent(new Event('pointerdown'))
        await Promise.resolve()
        expect(reports()).toBe(1)
        vi.setSystemTime(Date.now() + 5 * 60_000)
        window.dispatchEvent(new Event('keydown'))
        await vi.waitFor(() => expect(reports()).toBe(2))
    } finally {
        vi.useRealTimers()
    }
})

test('a page that comes back to a sleeping core stays covered until the core is awake', async () => {
    const release = vi.fn()
    mocks.overlay.mockReset().mockReturnValue(release)
    let waking = true
    let answer!: () => void
    const wakes = vi.fn()
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
        if (url === '/api/core/wake') {
            wakes()
            await new Promise<void>(resolve => { answer = resolve })
            waking = false
            return Response.json({ ok: true })
        }
        if (url === '/api/core/status') return Response.json({ connected: true, waking, jobs: [] })
        return new Promise<Response>((_, reject) => init?.signal?.addEventListener('abort', () => reject(new DOMException('', 'AbortError'))))
    }))
    // The loading screen of a page load covers it already.
    loadedStore.set(false)
    await pollCoreStatus({ skipStreamStart: true })
    expect(mocks.overlay).not.toHaveBeenCalled()

    loadedStore.set(true)
    await pollCoreStatus({ skipStreamStart: true })
    await pollCoreStatus({ skipStreamStart: true })
    await vi.waitFor(() => expect(wakes).toHaveBeenCalledTimes(1))
    expect(mocks.overlay).toHaveBeenCalledTimes(1)
    expect(release).not.toHaveBeenCalled()
    // The server is usable meanwhile: what is sent now waits there.
    expect(isServerCoreEnabled()).toBe(true)
    answer()
    await vi.waitFor(() => expect(release).toHaveBeenCalledTimes(1))

    await pollCoreStatus({ skipStreamStart: true })
    expect(mocks.overlay).toHaveBeenCalledTimes(1)
})

test('a silent event connection is replaced after a send or stop, and by the timer', async () => {
    vi.useFakeTimers()
    const streams: Array<{ controller: ReadableStreamDefaultController, signal: AbortSignal }> = []
    let beat = false
    const heartbeat = () => streams.at(-1)!.controller.enqueue(new TextEncoder().encode(': ping\n\n'))
    mocks.flush.mockResolvedValue(true)
    mocks.fetch.mockImplementation(async (url: string, init: RequestInit) => {
        if (url.includes('/api/core/events')) {
            let controller!: ReadableStreamDefaultController
            const body = new ReadableStream({ start(c) { controller = c } })
            streams.push({ controller, signal: init.signal! })
            return new Response(body)
        }
        if (url.includes('/api/core/status')) return Response.json({ connected: true, jobs: [], chatChanges: [] })
        if (beat) heartbeat()
        return Response.json(url.includes('/api/core/send') ? { jobId: `silent-${mocks.fetch.mock.calls.length}` } : {})
    })
    try {
        startCoreClient()
        await vi.advanceTimersByTimeAsync(1_000)
        expect(streams).toHaveLength(1)

        // An event that arrives while sending proves that the connection works.
        beat = true
        await send('char', 'chat', 'hi')
        await vi.advanceTimersByTimeAsync(4_000)
        expect(streams).toHaveLength(1)

        beat = false
        await send('char', 'chat', 'hi')
        await vi.advanceTimersByTimeAsync(4_000)
        expect(streams).toHaveLength(2)
        expect(streams[0].signal.aborted).toBe(true)

        await stop('chat')
        await vi.advanceTimersByTimeAsync(4_000)
        expect(streams).toHaveLength(3)

        // Regular heartbeats keep the connection; two missed ones replace it.
        for (let i = 0; i < 6; i++) {
            await vi.advanceTimersByTimeAsync(20_000)
            heartbeat()
        }
        expect(streams).toHaveLength(3)
        await vi.advanceTimersByTimeAsync(76_000)
        expect(streams).toHaveLength(4)
    } finally {
        stopCoreClient()
        vi.useRealTimers()
    }
})
