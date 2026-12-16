import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest'
import { get, writable } from 'svelte/store'

const mocks = vi.hoisted(() => ({
    coreRuntime: true,
    translateHTML: vi.fn(),
    parseMarkdown: vi.fn(),
    globalFetch: vi.fn(),
    notifyError: vi.fn(),
    runVITS: vi.fn(),
    kvStore: new Map<string, Uint8Array>(),
    setItemError: null as Error | null,
    db: {
        autoTranslate: true,
        translator: 'ko',
        translatorType: 'llm',
        autoTranslateCachedOnly: false,
        translateBeforeHTMLFormatting: false,
        legacyTranslation: false,
        openAIKey: 'sk-test',
        elevenLabKey: 'el-test',
        characters: [{
            chaId: 'char-1',
            name: 'Alice',
            viewScreen: 'emotion',
            chats: [{
                id: 'chat-1',
                message: [
                    { role: 'user', data: 'Hi', chatId: 'm-user' },
                    { role: 'char', data: 'Hello world', chatId: 'm-char' },
                    { role: 'char', data: 'Comment note', chatId: 'm-comment', isComment: true },
                    { role: 'char', data: 'Disabled note', chatId: 'm-disabled', disabled: true },
                ],
            }],
        }],
    },
}))

const charEmotionStore = writable<Record<string, [string, string, number][]>>({})

vi.mock('./coreFlag', () => ({
    isCoreRuntime: () => mocks.coreRuntime,
}))

vi.mock('../storage/database.svelte', () => ({
    getDatabase: () => mocks.db,
    getCurrentCharacter: () => mocks.db.characters[0],
}))

vi.mock('../stores.svelte', () => ({
    get CharEmotion() { return charEmotionStore },
    createSimpleCharacter: (c: any) => ({ type: 'simple', chaId: c?.chaId ?? 'char-1', customscript: [] }),
}))

vi.mock('../parser/parser.svelte', () => ({
    ParseMarkdown: mocks.parseMarkdown,
    risuChatParser: (t: string) => t,
    hasher: async (bytes: Uint8Array) => Buffer.from(bytes).toString('hex'),
}))

vi.mock('../translator/translator', () => ({
    translateHTML: mocks.translateHTML,
    runTranslator: vi.fn(async (t: string) => t),
    translateVox: vi.fn(async (t: string) => t),
}))

vi.mock('../globalApi.svelte', () => ({
    globalFetch: mocks.globalFetch,
    loadAsset: vi.fn(async () => new Uint8Array()),
    forageStorage: {
        Init: vi.fn(async () => {}),
        setItem: vi.fn(async (key: string, value: Uint8Array) => {
            if (mocks.setItemError) throw mocks.setItemError
            mocks.kvStore.set(key, value)
        }),
        getItem: vi.fn(async (key: string) => mocks.kvStore.get(key) ?? null),
        removeItem: vi.fn(async (key: string) => {
            mocks.kvStore.delete(key)
        }),
    },
}))

vi.mock('../alert', () => ({
    notifyError: mocks.notifyError,
}))

vi.mock('../../lang', () => ({
    language: { errors: { httpError: 'HTTP Error: ' } },
}))

vi.mock('../util', () => ({
    sleep: vi.fn(async () => {}),
}))

vi.mock('../process/transformers', () => ({
    runVITS: mocks.runVITS,
}))

import { autoTranslateCommittedOutputs, shouldServerAutoTranslate } from './serverAutoTranslate'
import {
    createCoreEmotionPublisher,
    isAllowedEmotionAssetRef,
    sanitizeCoreEmotionState,
    VIEW_SCREEN_IMGGEN_PREFIX,
} from './coreEmotion'
import {
    sayTTS,
    playSynthesizedAudio,
    setCoreTtsHandlers,
    type CoreTtsDispatchPayload,
} from '../process/tts'
import {
    registerTTSPostprocessor,
    registerTTSPreprocessor,
    unregisterTTSPostprocessor,
    unregisterTTSPreprocessor,
} from '../process/ttsHooks'

beforeEach(() => {
    vi.clearAllMocks()
    mocks.coreRuntime = true
    mocks.kvStore.clear()
    mocks.setItemError = null
    charEmotionStore.set({})
    mocks.db.autoTranslate = true
    mocks.db.translator = 'ko'
    mocks.db.translatorType = 'llm'
    mocks.db.autoTranslateCachedOnly = false
    mocks.db.translateBeforeHTMLFormatting = false
    mocks.db.legacyTranslation = false
    mocks.db.characters[0].chats[0].message = [
        { role: 'user', data: 'Hi', chatId: 'm-user' },
        { role: 'char', data: 'Hello world', chatId: 'm-char' },
        { role: 'char', data: 'Comment note', chatId: 'm-comment', isComment: true },
        { role: 'char', data: 'Disabled note', chatId: 'm-disabled', disabled: true },
    ]
    mocks.parseMarkdown.mockImplementation(async (text: string, _char: any, mode: string) => `<${mode}>${text}</${mode}>`)
    mocks.translateHTML.mockImplementation(async (html: string, _rev: boolean, _char: any, _idx: number, _regen: boolean, opts?: any) => {
        opts?.onCacheState?.(false)
        return `[KO]${html}`
    })
})

afterEach(() => {
    setCoreTtsHandlers(null, null)
    vi.unstubAllGlobals()
})

describe('P3 serverAutoTranslate', () => {
    test('respects autoTranslate, translator, translatorType=none, and autoTranslateCachedOnly for llm', () => {
        expect(shouldServerAutoTranslate(mocks.db as any)).toBe(true)
        expect(shouldServerAutoTranslate({ ...mocks.db, autoTranslate: false } as any)).toBe(false)
        expect(shouldServerAutoTranslate({ ...mocks.db, translator: '' } as any)).toBe(false)
        expect(shouldServerAutoTranslate({ ...mocks.db, translatorType: 'none' } as any)).toBe(false)
        expect(shouldServerAutoTranslate({ ...mocks.db, autoTranslateCachedOnly: true, translatorType: 'llm' } as any)).toBe(false)
        expect(shouldServerAutoTranslate({ ...mocks.db, autoTranslateCachedOnly: true, translatorType: 'googleCloud' } as any)).toBe(true)
    })

    test('translates only committed char messages across all 3 paths, reuses display.lookup, and never mutates msg.data', async () => {
        const lookup = vi.fn(() => 'cached-display')
        const target = { chaId: 'char-1', chatId: 'chat-1' }

        // Path 1: !legacyTranslation ('pretranslate') with display lookup
        const r1 = await autoTranslateCommittedOutputs(target, ['m-user', 'm-char', 'm-comment', 'm-disabled'], {
            display: { lookup },
        })
        expect(r1).toEqual({ translated: true, failedMessageIds: [] })
        expect(mocks.parseMarkdown).toHaveBeenCalledOnce()
        expect(mocks.parseMarkdown.mock.calls[0][2]).toBe('pretranslate')
        expect(typeof mocks.parseMarkdown.mock.calls[0][5]?.lookup).toBe('function')
        expect(await mocks.parseMarkdown.mock.calls[0][5].lookup('x')).toBe('cached-display')
        expect(lookup).toHaveBeenCalledWith(expect.objectContaining(target), 'x')
        expect(mocks.translateHTML).toHaveBeenCalledOnce()
        expect(mocks.translateHTML.mock.calls[0][0]).toBe('<pretranslate>Hello world</pretranslate>')
        expect(mocks.db.characters[0].chats[0].message[1].data).toBe('Hello world')

        // Path 2: legacyTranslation ('notrim')
        vi.clearAllMocks()
        mocks.db.legacyTranslation = true
        const r2 = await autoTranslateCommittedOutputs(target, ['m-char'], { display: { lookup } })
        expect(r2.translated).toBe(true)
        expect(mocks.parseMarkdown.mock.calls[0][2]).toBe('notrim')

        // Path 3: llm + translateBeforeHTMLFormatting (raw text without ParseMarkdown)
        vi.clearAllMocks()
        mocks.db.translateBeforeHTMLFormatting = true
        const r3 = await autoTranslateCommittedOutputs(target, ['m-char'])
        expect(r3.translated).toBe(true)
        expect(mocks.parseMarkdown).not.toHaveBeenCalled()
        expect(mocks.translateHTML.mock.calls[0][0]).toBe('Hello world')
    })

    test('reports API and cache persist errors explicitly without throwing or altering msg.data', async () => {
        mocks.translateHTML.mockImplementationOnce(async (_html: string, _r: boolean, _c: any, _i: number, _g: boolean, opts?: any) => {
            opts?.onError?.('429 Too Many Requests')
            return _html
        })
        const res = await autoTranslateCommittedOutputs({ chaId: 'char-1', chatId: 'chat-1' }, ['m-char'])
        expect(res).toEqual({
            translated: false,
            failedMessageIds: ['m-char'],
            error: '429 Too Many Requests',
        })
        expect(mocks.db.characters[0].chats[0].message[1].data).toBe('Hello world')

        mocks.translateHTML.mockImplementationOnce(async (html: string, _r: boolean, _c: any, _i: number, _g: boolean, opts?: any) => {
            opts?.onPersistError?.(new Error('disk full'))
            return html
        })
        const res2 = await autoTranslateCommittedOutputs({ chaId: 'char-1', chatId: 'chat-1' }, ['m-char'])
        expect(res2.failedMessageIds).toEqual(['m-char'])
        expect(res2.error).toContain('disk full')
    })
})

describe('P3 coreEmotion', () => {
    test('persists imggen data URI under cache/viewscreen-imggen/ (separate from inlay/), cleans superseded asset, and isolates rooms', async () => {
        const sent: Array<Record<string, unknown>> = []
        const pub = createCoreEmotionPublisher({ send: (p) => sent.push(p) })

        const ctx1 = pub.prepareJobContext('char-1', 'chat-1')
        const pngData = 'data:image/png;base64,iVBORw0KGgo='
        charEmotionStore.set({ 'char-1': [['imggen', pngData, 1000]] })

        const out1 = await pub.collectAndPublish(ctx1, 'imggen')
        expect(out1.published).toBe(true)
        expect(out1.error).toBeUndefined()
        expect(sent).toHaveLength(1)
        const ref1 = (sent[0].history as [string, string, number][])[0][1]
        expect(ref1.startsWith(VIEW_SCREEN_IMGGEN_PREFIX)).toBe(true)
        expect(ref1.startsWith('inlay/')).toBe(false)
        expect(mocks.kvStore.has(ref1)).toBe(true)

        // Room 2 starts with clean history (room 1 does not leak into room 2).
        const ctx2 = pub.prepareJobContext('char-1', 'chat-2')
        expect(get(charEmotionStore)['char-1']).toBeUndefined()
        charEmotionStore.set({ 'char-1': [['happy', 'assets/happy.webp', 2000]] })
        const out2 = await pub.collectAndPublish(ctx2, 'emotion')
        expect(out2.published).toBe(true)
        expect(sent).toHaveLength(2)
        expect(sent[1]).toMatchObject({ chaId: 'char-1', chatId: 'chat-2', viewScreen: 'emotion' })

        // Returning to room 1 restores room 1's history; generating a new image cleans up the superseded asset.
        const ctx1b = pub.prepareJobContext('char-1', 'chat-1')
        expect(get(charEmotionStore)['char-1']).toEqual([['imggen', ref1, 1000]])
        const pngData2 = 'data:image/png;base64,AAAA'
        charEmotionStore.set({ 'char-1': [['imggen', pngData2, 3000]] })
        const out1b = await pub.collectAndPublish(ctx1b, 'imggen')
        expect(out1b.published).toBe(true)
        const ref2 = (sent[2].history as [string, string, number][])[0][1]
        expect(ref2).not.toBe(ref1)
        expect(mocks.kvStore.has(ref2)).toBe(true)
        expect(mocks.kvStore.has(ref1)).toBe(false)
    })

    test('allowlist sanitizer rejects inlay/ and traversal refs, and storage failure surfaces explicitly', async () => {
        expect(isAllowedEmotionAssetRef('assets/a.png')).toBe(true)
        expect(isAllowedEmotionAssetRef('cache/viewscreen-imggen/a.webp')).toBe(true)
        expect(isAllowedEmotionAssetRef('inlay/a.png')).toBe(false)
        expect(isAllowedEmotionAssetRef('assets/../secret')).toBe(false)
        expect(sanitizeCoreEmotionState({
            chaId: 'c', chatId: 'r', viewScreen: 'imggen', seq: 1, updatedAt: 1,
            history: [['imggen', 'inlay/bad.png', 1]],
        })).toBeNull()

        mocks.setItemError = new Error('kv write failed')
        const sent: Array<Record<string, unknown>> = []
        const pub = createCoreEmotionPublisher({ send: (p) => sent.push(p) })
        const ctx = pub.prepareJobContext('char-1', 'chat-1')
        charEmotionStore.set({ 'char-1': [['imggen', 'data:image/png;base64,AAAA', 1000]] })
        const out = await pub.collectAndPublish(ctx, 'imggen')
        expect(out.published).toBe(false)
        expect(out.error).toContain('kv write failed')
        expect(sent).toHaveLength(0)
    })
})

describe('P3 TTS server/device split', () => {
    test('core dispatches device synthesis modes after ttsReadOnlyQuoted + BeforeTTS without invoking local speechSynthesis or VITS', async () => {
        const speak = vi.fn()
        vi.stubGlobal('speechSynthesis', { speak, getVoices: () => [] })
        const dispatched: CoreTtsDispatchPayload[] = []
        setCoreTtsHandlers((p) => { dispatched.push(p) })

        const preHook = (ctx: { text: string }) => ({ text: `[hook]${ctx.text}` })
        registerTTSPreprocessor(preHook)
        try {
            await sayTTS({
                chaId: 'char-1',
                ttsMode: 'webspeech',
                ttsSpeech: 'Voice1',
                ttsReadOnlyQuoted: true,
            } as any, 'Narration "Hello *friend*" end')

            expect(speak).not.toHaveBeenCalled()
            expect(dispatched).toEqual([{
                kind: 'device',
                ttsMode: 'webspeech',
                characterId: 'char-1',
                text: '[hook]Hello friend',
                voice: 'Voice1',
            }])

            await sayTTS({ chaId: 'char-1', ttsMode: 'vits' } as any, 'Hi VITS')
            expect(mocks.runVITS).not.toHaveBeenCalled()
            expect(dispatched[1]).toMatchObject({ kind: 'device', ttsMode: 'vits', text: '[hook]Hi VITS' })

            // ttsMode === 'none' does nothing in core runtime
            await sayTTS({ chaId: 'char-1', ttsMode: 'none' } as any, 'Should skip')
            expect(dispatched).toHaveLength(2)
        } finally {
            unregisterTTSPreprocessor(preHook)
        }
    })

    test('automatic audio rechecks the target after decoding without changing manual playback', async () => {
        mocks.coreRuntime = false
        const start = vi.fn()
        const close = vi.fn()
        vi.stubGlobal('AudioContext', class {
            decodeAudioData = async () => ({})
            createBufferSource = () => ({ connect: vi.fn(), start })
            close = close
        })
        let active = true
        const pending = playSynthesizedAudio(new ArrayBuffer(4), 'audio/wav', 1, () => active)
        active = false
        await pending
        expect(start).not.toHaveBeenCalled()
        expect(close).toHaveBeenCalledOnce()
        await playSynthesizedAudio(new ArrayBuffer(4), 'audio/wav')
        expect(start).toHaveBeenCalledOnce()
    })

    test('core synthesizes external voice API once, runs AfterTTS hooks, and dispatches audio bytes without AudioContext', async () => {
        const audioCtor = vi.fn()
        vi.stubGlobal('AudioContext', audioCtor)
        mocks.globalFetch.mockResolvedValueOnce({
            ok: true,
            data: new Uint8Array([10, 20, 30]),
        })
        const dispatched: CoreTtsDispatchPayload[] = []
        setCoreTtsHandlers((p) => { dispatched.push(p) })
        const postSpy = vi.fn(() => ({ audio: new Uint8Array([99, 100]).buffer, mimeType: 'audio/ogg' }))
        registerTTSPostprocessor(postSpy)

        try {
            await sayTTS({
                chaId: 'char-1',
                ttsMode: 'openai',
                oaiVoice: 'alloy',
            } as any, 'Speak externally')

            expect(mocks.globalFetch).toHaveBeenCalledOnce()
            expect(postSpy).toHaveBeenCalledOnce()
            expect(audioCtor).not.toHaveBeenCalled()
            expect(dispatched).toHaveLength(1)
            expect(dispatched[0]).toMatchObject({
                kind: 'audio',
                ttsMode: 'openai',
                characterId: 'char-1',
                mimeType: 'audio/ogg',
            })
            if (dispatched[0].kind === 'audio') {
                expect(Array.from(new Uint8Array(dispatched[0].audio))).toEqual([99, 100])
            }
        } finally {
            unregisterTTSPostprocessor(postSpy)
        }
    })

    test('core skips BeforeTTS and paid external API synthesis when no TTS handler or no SSE receivers exist', async () => {
        const preSpy = vi.fn((ctx: { text: string }) => ({ text: `[pre]${ctx.text}` }))
        registerTTSPreprocessor(preSpy)
        const fetchSpy = vi.fn()
        vi.stubGlobal('fetch', fetchSpy)

        try {
            // 1) No handler registered (e.g. .po batch or outside TTS-enabled job): skips before preprocessing & API call
            setCoreTtsHandlers(null, null)
            await sayTTS({ chaId: 'char-1', ttsMode: 'openai', oaiVoice: 'alloy' } as any, 'Skip without handler')
            await sayTTS({ chaId: 'char-1', ttsMode: 'elevenlab', ttsSpeech: 'voice-1' } as any, 'Skip elevenlab')
            expect(preSpy).not.toHaveBeenCalled()
            expect(mocks.globalFetch).not.toHaveBeenCalled()
            expect(fetchSpy).not.toHaveBeenCalled()

            // 2) Handler registered, but 0 SSE devices connected (canDispatch returns false): skips before synthesis
            const dispatched: CoreTtsDispatchPayload[] = []
            let hasReceiver = false
            setCoreTtsHandlers((p) => { dispatched.push(p) }, null, () => hasReceiver)
            await sayTTS({ chaId: 'char-1', ttsMode: 'openai', oaiVoice: 'alloy' } as any, 'No device connected')
            await sayTTS({ chaId: 'char-1', ttsMode: 'webspeech', ttsSpeech: 'Voice1' } as any, 'No device webspeech')
            expect(preSpy).not.toHaveBeenCalled()
            expect(mocks.globalFetch).not.toHaveBeenCalled()
            expect(dispatched).toHaveLength(0)

            // 3) Device connects (canDispatch returns true): synthesizes once and dispatches
            hasReceiver = true
            mocks.globalFetch.mockResolvedValueOnce({ ok: true, data: new Uint8Array([1, 2, 3]) })
            await sayTTS({ chaId: 'char-1', ttsMode: 'openai', oaiVoice: 'alloy' } as any, 'Now connected')
            expect(preSpy).toHaveBeenCalledTimes(1)
            expect(mocks.globalFetch).toHaveBeenCalledTimes(1)
            expect(dispatched).toHaveLength(1)
            expect(dispatched[0]).toMatchObject({ kind: 'audio', ttsMode: 'openai' })
        } finally {
            unregisterTTSPreprocessor(preSpy)
        }
    })

    test('non-server/manual runtime keeps original local webspeech playback', async () => {
        mocks.coreRuntime = false
        const speak = vi.fn()
        class FakeUtterance {
            text: string
            voice: any = null
            constructor(text: string) { this.text = text }
        }
        vi.stubGlobal('SpeechSynthesisUtterance', FakeUtterance)
        vi.stubGlobal('speechSynthesis', { speak, getVoices: () => [{ name: 'Voice1' }] })

        await sayTTS({ chaId: 'char-1', ttsMode: 'webspeech', ttsSpeech: 'Voice1' } as any, 'Local voice')
        expect(speak).toHaveBeenCalledOnce()
        expect(speak.mock.calls[0][0].text).toBe('Local voice')
    })
})
