import { describe, it, expect, vi, beforeEach } from 'vitest'

const store = new Map<string, unknown>()
let writeError: Error | null = null
let coreRuntime = false
const dbState: Record<string, any> = {
    translatorType: 'llm',
    translator: 'ko',
    translatorInputLanguage: 'auto',
    aiModel: 'openai',
    htmlTranslation: false,
    combineTranslation: false,
    playMessageOnTranslateEnd: false,
    translateSound: 'chime',
    translateSoundVolume: 0.5,
    google: { accessToken: 'tok', projectId: 'proj' },
    characters: [],
    translatorPrompt: '',
}
const globalFetch = vi.fn()
const playNotificationSound = vi.fn()
vi.mock('../core/coreFlag', () => ({ isCoreRuntime: () => coreRuntime }))
vi.mock('../storage/persistentKv', () => ({
    makeHashedStorageKey: async (prefix: string, text: string) => prefix + text,
    readPersistentJson: async (key: string) => store.get(key) ?? null,
    writePersistentJson: async (key: string, value: unknown) => {
        if (writeError) throw writeError
        store.set(key, value)
    },
    clearPersistentPrefix: async () => { store.clear() },
    listPersistentKeys: async () => [...store.keys()],
}))
const requestChatData = vi.fn(async (..._args: unknown[]) => ({ type: 'success', result: '' }))
vi.mock('../process/request/request', () => ({ requestChatData }))
vi.mock('../storage/database.svelte', () => ({
    getDatabase: () => dbState,
}))
vi.mock('../globalApi.svelte', () => ({ globalFetch }))
vi.mock('../alert', () => ({ notifyError: vi.fn() }))
vi.mock('../process/index.svelte', () => ({ doingChat: { subscribe: (fn: (v: boolean) => void) => { fn(false); return () => {} } } }))
vi.mock('../parser/parser.svelte', () => ({ applyMarkdownToNode: vi.fn(), risuChatParser: (t: string) => t }))
vi.mock('../stores.svelte', () => ({ selectedCharID: { subscribe: (fn: (v: number) => void) => { fn(0); return () => {} } } }))
vi.mock('../process/modules', () => ({ getModuleRegexScripts: () => [] }))
vi.mock('../process/scripts', () => ({ processScriptFull: vi.fn(async (_c: unknown, text: string) => ({ data: text })) }))
vi.mock('../notificationSound', () => ({ playNotificationSound }))
vi.mock('./presets', async (orig) => ({
    ...(await orig<object>()),
    getCurrentTranslatorPreset: () => ({ prompt: '', maxResponse: 100 }),
}))

// A fresh module stands in for a reload: the persistent store survives it.
const load = async () => {
    vi.resetModules()
    return import('./translator')
}

describe('LLM translation cache', () => {
    beforeEach(() => {
        store.clear()
        writeError = null
        coreRuntime = false
        dbState.translatorType = 'llm'
        dbState.translator = 'ko'
        dbState.playMessageOnTranslateEnd = false
        requestChatData.mockClear()
        globalFetch.mockClear()
        playNotificationSound.mockClear()
    })

    it('respects phone edits, imports and deletion on an already running core', async () => {
        const core = await load()
        const phone = await load()
        coreRuntime = true
        await core.setLLMCache('source', 'old')
        expect(await core.translate('source', false)).toBe('old')
        await phone.setLLMCache('source', 'edited')
        expect(await core.translate('source', false)).toBe('edited')
        await phone.importLLMCacheFromJSON({ source: 'imported' })
        expect(await core.translateHTML('source', false, '', 0)).toBe('imported')
        await phone.clearLLMCache()
        expect(await core.getLLMCache('source')).toBeNull()
        requestChatData.mockResolvedValueOnce({ type: 'success', result: 'fresh' })
        expect(await core.translateHTML('source', false, '', 0)).toBe('fresh')
        expect(requestChatData).toHaveBeenCalledOnce()
    })

    it('keeps the inverse composer lookup until the source translation changes', async () => {
        const core = await load()
        const phone = await load()
        coreRuntime = true
        requestChatData.mockResolvedValueOnce({ type: 'success', result: 'translated' })
        expect(await core.translate('source', false)).toBe('translated')
        expect(await core.translate('translated', true)).toBe('source')
        expect(requestChatData).toHaveBeenCalledOnce()
        await phone.clearLLMCache()
        requestChatData.mockResolvedValueOnce({ type: 'success', result: 'different' })
        expect(await core.translate('translated', true)).toBe('different')
        expect(requestChatData).toHaveBeenCalledTimes(2)
    })

    it('does not cache a provider result received after cancellation', async () => {
        const t = await load()
        const controller = new AbortController()
        requestChatData.mockImplementationOnce(async () => {
            controller.abort()
            return { type: 'success', result: 'late' }
        })
        await t.translate('cancelled', true, { abortSignal: controller.signal })
        expect(requestChatData.mock.calls[0].at(-1)).toBe(controller.signal)
        expect(await t.getLLMCache('cancelled')).toBeNull()
        expect(store.size).toBe(0)
    })

    it('uses cached body text locally and delegates only misses and explicit retries', async () => {
        const t = await load()
        const requestBody = vi.fn(async (text: string, regenerate: boolean) => {
            const value = regenerate ? 'second' : 'first'
            store.set('cache/llm-translate/' + text, { key: text, value })
            return { value, fresh: true }
        })
        const render = (regenerate = false) => t.translateHTML('source', false, '', 0, regenerate, { requestBody })
        expect(await render()).toBe('first')
        expect(await render()).toBe('first')
        expect(await render(true)).toBe('second')
        expect(await render()).toBe('second')
        expect(requestBody.mock.calls).toEqual([['source', false], ['source', true]])
        expect(requestChatData).not.toHaveBeenCalled()
    })

    it('while the core generates, uses only cached LLM text like the original', async () => {
        const t = await load()
        let busy = true
        const requestBody = vi.fn(async () => ({ value: 'fresh', fresh: true }))
        const render = (text: string, regenerate = false) =>
            t.translateHTML(text, false, '', 0, regenerate, { requestBody, coreBusy: () => busy })
        store.set('cache/llm-translate/cached', { key: 'cached', value: 'from cache' })
        expect(await render('cached')).toBe('from cache')
        expect(await render('missing')).toBe('missing')
        expect(await render('missing', true)).toBe('missing')
        expect(requestBody).not.toHaveBeenCalled()
        dbState.translatorType = 'deepl'
        expect(await render('missing')).toBe('missing')
        expect(requestBody).not.toHaveBeenCalled()
        busy = false
        expect(await render('missing')).toBe('fresh')
        expect(requestBody).toHaveBeenCalledOnce()
    })

    it('does not fall back to client API calls after a failed remote HTML translation', async () => {
        const t = await load()
        dbState.translatorType = 'deepl'
        const requestBody = vi.fn().mockRejectedValue(new Error('offline'))
        expect(await t.translateHTML('original', false, '', 0, false, { requestBody })).toBe('original')
        expect(requestBody).toHaveBeenCalledOnce()
        expect(globalFetch).not.toHaveBeenCalled()
        expect(requestChatData).not.toHaveBeenCalled()
    })

    it('remembers an empty reply for the session only and never stores it', async () => {
        let t = await load()
        requestChatData.mockResolvedValueOnce({ type: 'success', result: '' })
        expect(await t.runTranslator('Hello there', false, 'ko', 'en')).toBe('')
        expect(store.size).toBe(0)
        expect(await t.getLLMCache('Hello there')).toBeNull()
        // Same text again in this session (a different runTranslator input, so its
        // own result list does not answer): no second request.
        expect(await t.runTranslator('Hello there\n', false, 'ko', 'en')).toBe('')
        expect(requestChatData).toHaveBeenCalledTimes(1)

        t = await load()
        requestChatData.mockResolvedValueOnce({ type: 'success', result: '안녕하세요' })
        expect(await t.runTranslator('Hello there', false, 'ko', 'en')).toBe('안녕하세요')
        expect(requestChatData).toHaveBeenCalledTimes(2)
        expect(await t.getLLMCache('Hello there')).toBe('안녕하세요')
    })

    it('serves a stored translation without a request', async () => {
        const t = await load()
        await t.setLLMCache('Good night', '잘 자요')
        expect(await t.runTranslator('Good night', false, 'ko', 'en')).toBe('잘 자요')
        expect(requestChatData).not.toHaveBeenCalled()
    })

    it('keeps the cached translation when a regenerate comes back empty', async () => {
        const t = await load()
        await t.setLLMCache('Morning', '좋은 아침')
        requestChatData.mockResolvedValueOnce({ type: 'success', result: '' })
        expect(await t.translateHTML('Morning', false, '', -1, true)).toBe('')
        // The next view, the edit dialog and a reload all still see the old one.
        expect(await t.translateHTML('Morning', false, '', -1)).toBe('좋은 아침')
        expect(await t.getLLMCache('Morning')).toBe('좋은 아침')
        const reloaded = await load()
        expect(await reloaded.getLLMCache('Morning')).toBe('좋은 아침')
        expect(requestChatData).toHaveBeenCalledTimes(1)
    })

    it('serves a translation imported after an empty reply', async () => {
        const t = await load()
        requestChatData.mockResolvedValueOnce({ type: 'success', result: '' })
        expect(await t.translateHTML('Evening', false, '', -1)).toBe('')
        await t.importLLMCacheFromJSON({ Evening: '좋은 저녁' })
        expect(await t.translateHTML('Evening', false, '', -1)).toBe('좋은 저녁')
        expect(requestChatData).toHaveBeenCalledTimes(1)
    })

    it('skips an empty entry stored by an older version', async () => {
        store.set('cache/llm-translate/Old blank', { key: 'Old blank', value: '' })
        const t = await load()
        expect(await t.getLLMCache('Old blank')).toBeNull()
        requestChatData.mockResolvedValueOnce({ type: 'success', result: '예전 빈칸' })
        expect(await t.runTranslator('Old blank', false, 'ko', 'en')).toBe('예전 빈칸')
        expect(requestChatData).toHaveBeenCalledTimes(1)
    })

    it('reports LLM persist errors, suppresses core sound, and guards translatorType=none', async () => {
        coreRuntime = true
        dbState.playMessageOnTranslateEnd = true
        writeError = new Error('storage down')
        const onPersistError = vi.fn()
        const t = await load()
        requestChatData.mockResolvedValueOnce({ type: 'success', result: '서버 번역' })
        expect(await t.translateHTML('Server text', false, '', -1, false, { onPersistError })).toBe('서버 번역')
        expect(onPersistError).toHaveBeenCalledOnce()
        expect(playNotificationSound).not.toHaveBeenCalled()

        dbState.translatorType = 'none'
        expect(await t.translateHTML('Keep raw', false, '', -1)).toBe('Keep raw')
        expect(requestChatData).toHaveBeenCalledTimes(1)
    })

    it('persists non-LLM HTML translations across reloads and bypasses cache on regenerate', async () => {
        dbState.translatorType = 'deepl'
        dbState.deeplOptions = { key: 'test-key', freeApi: true }
        globalFetch.mockResolvedValueOnce({
            ok: true,
            data: { translations: [{ text: '안녕 세상' }] },
        })
        let t = await load()
        const first = await t.translateHTML('<p>Hello world</p>', false, '', -1)
        expect(first).toContain('안녕 세상')
        expect(globalFetch).toHaveBeenCalledTimes(1)

        // Fresh module simulates reopening the phone or another device: cache hit, zero API calls.
        t = await load()
        const cachedStates: boolean[] = []
        const second = await t.translateHTML('<p>Hello world</p>', false, '', -1, false, {
            onCacheState: (c) => cachedStates.push(c),
        })
        expect(second).toContain('안녕 세상')
        expect(cachedStates).toEqual([true])
        expect(globalFetch).toHaveBeenCalledTimes(1)

        // Manual regenerate bypasses both persistent and in-memory cache.
        globalFetch.mockResolvedValueOnce({
            ok: true,
            data: { translations: [{ text: '반가워 세상' }] },
        })
        const third = await t.translateHTML('<p>Hello world</p>', false, '', -1, true)
        expect(third).toContain('반가워 세상')
        expect(globalFetch).toHaveBeenCalledTimes(2)
    })
})
