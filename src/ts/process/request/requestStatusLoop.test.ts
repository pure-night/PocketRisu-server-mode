import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { get } from 'svelte/store'
import { requestStatuses, stopStatusTimer } from '../../status/requestStatus'
import type { ModelPreset } from '../../preset/types'

const mocks = vi.hoisted(() => ({
    isCore: true,
    db: {
        requestRetrys: 2,
        aiModel: 'gpt-4o',
        showRequestStatus: true,
        fallbackModels: { model: [''] } as Record<string, string[]>,
        currentPluginProvider: 'MyCustomPlugin',
        customProxyRequestModel: 'proxy-gpt',
        useStreaming: true,
        modelPresets: [] as ModelPreset[],
    } as Record<string, any>,
    chat: {} as Record<string, any>,
    sendOpenAI: vi.fn(),
    sendClaude: vi.fn(),
    pluginProcess: vi.fn(),
    sendPresetChat: vi.fn(),
    binding: { kind: 'classic', mode: 'global' } as any,
}))

vi.mock('../../core/coreFlag', () => ({
    isCoreRuntime: () => mocks.isCore,
}))

vi.mock('../../storage/database.svelte', () => ({
    getDatabase: () => mocks.db,
    getCurrentCharacter: () => null,
    getCurrentChat: () => mocks.chat,
}))

vi.mock('../../plugins/plugins.svelte', () => ({
    pluginV2: {
        replacerbeforeRequest: new Set(),
        replacerafterRequest: new Set(),
        providers: new Map([['MyCustomPlugin', vi.fn()]]),
    },
    pluginProcess: mocks.pluginProcess,
}))

vi.mock('../triggers', () => ({ runTrigger: vi.fn() }))
vi.mock('../../parser/parser.svelte', () => ({
    risuChatParser: vi.fn((s: string) => s),
    risuUnescape: (s: string) => s,
    risuEscape: (s: string) => s,
}))
vi.mock('../../tokenizer', () => ({
    tokenizeNum: vi.fn(async (s: string) => Math.ceil(s.length / 4)),
    encodeWithTokenizer: vi.fn(async (s: string) => new Array(Math.max(1, Math.ceil(s.length / 4))).fill(0)),
}))
vi.mock('./openAI/requests', () => ({
    requestOpenAI: mocks.sendOpenAI,
    requestOpenAILegacyInstruct: vi.fn(),
    requestOpenAIResponseAPI: vi.fn(),
}))
vi.mock('./anthropic', () => ({
    requestClaude: mocks.sendClaude,
}))
vi.mock('./google', () => ({
    requestGoogleCloudVertex: vi.fn(),
}))
vi.mock('./modelPresetBinding', () => ({
    resolveChatModelBinding: () => mocks.binding,
    classicModelIdFor: () => undefined,
    buildModelPresetCredential: () => ({ kind: 'bearer', apiKey: 'k' }),
    applyPromptPresetParams: (preset: ModelPreset) => preset,
    presetSupportsVision: () => false,
}))
vi.mock('../../preset/adapter', () => ({
    sendChatRequest: mocks.sendPresetChat,
    streamChatRequest: vi.fn(),
    previewChatRequest: vi.fn(),
    sendAnthropicChatRequest: vi.fn(),
    streamAnthropicChatRequest: vi.fn(),
    previewAnthropicChatRequest: vi.fn(),
    sendGoogleChatRequest: vi.fn(),
    streamGoogleChatRequest: vi.fn(),
    previewGoogleChatRequest: vi.fn(),
    runToolLoop: vi.fn(),
}))
vi.mock('../../model/modellist', async () => {
    const types = await import('../../model/types')
    return {
        ...types,
        getModelInfo: (id: string) => {
            if (id === 'gpt-4o') {
                return { id, name: 'GPT-4o', shortName: 'GPT-4o', flags: [], format: types.LLMFormat.OpenAICompatible }
            }
            if (id === 'claude-3-5-sonnet') {
                return { id, name: 'Claude 3.5 Sonnet', shortName: 'Claude 3.5 Sonnet', flags: [], format: types.LLMFormat.Anthropic }
            }
            if (id === 'pluginmodel:::my-plugin-llm') {
                return { id, name: 'Plugin Super LLM', shortName: 'Plugin Super LLM', flags: [], format: types.LLMFormat.Plugin }
            }
            return { id, name: id, flags: [], format: types.LLMFormat.OpenAICompatible }
        },
    }
})

import { requestChatData, type StreamResponseChunk } from './request'

function makePreset(): ModelPreset {
    return {
        id: 'preset-1',
        name: 'My Preset Model',
        profileSnapshot: {
            providerBaseId: 'openai',
            adapterKind: 'openai-compatible',
            modelId: 'gpt-4o-mini',
            endpointUrl: 'https://example.invalid/v1/chat/completions',
            auth: { kind: 'bearer', apiKey: 'test-key' },
            capabilities: ['streaming'],
        },
        parameters: {},
        toolUse: false,
    } as unknown as ModelPreset
}

function streamOf(chunks: StreamResponseChunk[]): ReadableStream<StreamResponseChunk> {
    return new ReadableStream<StreamResponseChunk>({
        start(controller) {
            for (const c of chunks) controller.enqueue(c)
            controller.close()
        },
    })
}

beforeEach(() => {
    stopStatusTimer()
    requestStatuses.set(new Map())
    mocks.isCore = true
    mocks.binding = { kind: 'classic', mode: 'global' }
    mocks.db = {
        requestRetrys: 2,
        aiModel: 'gpt-4o',
        showRequestStatus: true,
        fallbackModels: { model: [''] },
        currentPluginProvider: 'MyCustomPlugin',
        customProxyRequestModel: 'proxy-gpt',
        useStreaming: true,
        modelPresets: [],
    }
    mocks.chat = {}
    mocks.sendOpenAI.mockReset()
    mocks.sendClaude.mockReset()
    mocks.pluginProcess.mockReset()
    mocks.sendPresetChat.mockReset()
})

afterEach(() => {
    stopStatusTimer()
    requestStatuses.set(new Map())
})

describe('requestChatData request status loop integration', () => {
    it('publishes connecting -> retrying (#1) -> done on classic model failure -> retry -> success in server core', async () => {
        const snapshots: Array<{ id: string, label: string, phase: string, retryAttempt?: number, startedAt: number }> = []
        const unsub = requestStatuses.subscribe((m) => {
            const e = m.get('gen-1')
            if (e) {
                snapshots.push({
                    id: e.id,
                    label: e.label,
                    phase: e.phase,
                    retryAttempt: e.retryAttempt,
                    startedAt: e.startedAt,
                })
            }
        })

        mocks.sendOpenAI
            .mockResolvedValueOnce({ type: 'fail', result: '429 rate limit' })
            .mockResolvedValueOnce({ type: 'success', result: 'Hello after retry' })

        const res = await requestChatData(
            { formated: [{ role: 'user', content: 'Hi' }], bias: {}, tools: [], chatId: 'gen-1', realChatId: 'chat-1' },
            'model',
        )
        unsub()

        expect(res).toMatchObject({ type: 'success', result: 'Hello after retry' })
        expect(snapshots.some(s => s.phase === 'connecting' && s.label === 'GPT-4o' && s.retryAttempt === undefined)).toBe(true)
        expect(snapshots.some(s => s.phase === 'retrying' && s.retryAttempt === 1)).toBe(true)
        expect(snapshots.some(s => s.phase === 'failed')).toBe(false)

        const final = get(requestStatuses).get('gen-1')!
        expect(final.phase).toBe('done')
        expect(final.retryAttempt).toBe(1)
        expect(final.label).toBe('GPT-4o')
        expect(final.chatId).toBe('chat-1')
        expect(final.startedAt).toBe(snapshots[0].startedAt)
    })

    it('publishes fallback label, thinking/responding stream progress, and preserves stream chunks untouched', async () => {
        mocks.db.requestRetrys = 0
        mocks.db.fallbackModels = { model: ['', 'claude-3-5-sonnet'] }

        const phases: Array<{ label: string, phase: string, retryAttempt?: number }> = []
        const unsub = requestStatuses.subscribe((m) => {
            const e = m.get('gen-fb')
            if (e) phases.push({ label: e.label, phase: e.phase, retryAttempt: e.retryAttempt })
        })

        const rawChunks: StreamResponseChunk[] = [
            { '0': '<Thoughts>\nhmm\n</Thoughts>\n' },
            { '0': '<Thoughts>\nhmm\n</Thoughts>\nHi!' },
        ]
        mocks.sendOpenAI.mockResolvedValueOnce({ type: 'fail', result: 'primary down' })
        mocks.sendClaude.mockResolvedValueOnce({ type: 'streaming', result: streamOf(rawChunks) })

        const res = await requestChatData(
            { formated: [{ role: 'user', content: 'Hi' }], bias: {}, tools: [], chatId: 'gen-fb', realChatId: 'chat-1', useStreaming: true },
            'model',
        )
        expect(res.type).toBe('streaming')

        const received: StreamResponseChunk[] = []
        const reader = (res as { type: 'streaming', result: ReadableStream<StreamResponseChunk> }).result.getReader()
        while (true) {
            const { value, done } = await reader.read()
            if (done) break
            received.push(value)
        }
        unsub()

        // Stream chunks reach the caller unmodified.
        expect(received).toEqual(rawChunks)
        expect(phases.some(p => p.label === 'GPT-4o' && p.phase === 'connecting')).toBe(true)
        expect(phases.some(p => p.phase === 'retrying' && p.retryAttempt === 1)).toBe(true)
        expect(phases.some(p => p.label === 'Claude 3.5 Sonnet' && p.phase === 'thinking')).toBe(true)
        expect(phases.some(p => p.label === 'Claude 3.5 Sonnet' && p.phase === 'responding')).toBe(true)

        const final = get(requestStatuses).get('gen-fb')!
        expect(final.phase).toBe('done')
        expect(final.label).toBe('Claude 3.5 Sonnet')
        expect(final.retryAttempt).toBe(1)
    })

    it('publishes status and retryAttempt for plugin providers in server core without changing plugin contract', async () => {
        mocks.db.aiModel = 'pluginmodel:::my-plugin-llm'
        mocks.db.requestRetrys = 1
        mocks.pluginProcess
            .mockResolvedValueOnce({ success: false, content: 'temporary plugin error' })
            .mockResolvedValueOnce({ success: true, content: 'plugin answer' })

        const res = await requestChatData(
            { formated: [{ role: 'user', content: 'Hi' }], bias: {}, tools: [], chatId: 'gen-plug', realChatId: 'chat-p' },
            'model',
        )

        expect(res).toMatchObject({ type: 'success', result: 'plugin answer' })
        expect(mocks.pluginProcess).toHaveBeenCalledTimes(2)
        const final = get(requestStatuses).get('gen-plug')!
        expect(final.label).toBe('Plugin Super LLM')
        expect(final.phase).toBe('done')
        expect(final.retryAttempt).toBe(1)
    })

    it('emits retrying/retryAttempt once without duplicate entries or premature failed on ModelPreset retry', async () => {
        mocks.isCore = false
        const preset = makePreset()
        mocks.binding = { kind: 'modelPreset', preset }

        const phases: Array<{ phase: string, retryAttempt?: number }> = []
        const unsub = requestStatuses.subscribe((m) => {
            const e = m.get('gen-preset')
            if (e) phases.push({ phase: e.phase, retryAttempt: e.retryAttempt })
        })

        mocks.sendPresetChat
            .mockRejectedValueOnce(new Error('503 overloaded'))
            .mockResolvedValueOnce({ text: 'Preset ok', reasoning: [], usage: { completionTokens: 17 } })

        const res = await requestChatData(
            { formated: [{ role: 'user', content: 'Hi' }], bias: {}, tools: [], chatId: 'gen-preset', realChatId: 'chat-1', useStreaming: false },
            'model',
        )
        unsub()

        expect(res).toMatchObject({ type: 'success', result: 'Preset ok' })
        expect(get(requestStatuses).size).toBe(1)
        expect(phases.some(p => p.phase === 'failed')).toBe(false)
        expect(phases.some(p => p.phase === 'retrying' && p.retryAttempt === 1)).toBe(true)

        const final = get(requestStatuses).get('gen-preset')!
        expect(final.label).toBe('My Preset Model')
        expect(final.phase).toBe('done')
        expect(final.retryAttempt).toBe(1)
        expect(final.responseTokens).toBe(17)
    })

    it('preserves non-server classic behavior and never publishes status for previewBody', async () => {
        mocks.isCore = false
        mocks.sendOpenAI
            .mockResolvedValueOnce({ type: 'fail', result: 'retry me' })
            .mockResolvedValueOnce({ type: 'success', result: 'classic ok' })

        const res = await requestChatData(
            { formated: [{ role: 'user', content: 'Hi' }], bias: {}, tools: [], chatId: 'gen-local' },
            'model',
        )
        expect(res).toMatchObject({ type: 'success', result: 'classic ok' })
        expect(get(requestStatuses).size).toBe(0)

        mocks.isCore = true
        mocks.sendOpenAI.mockResolvedValueOnce({ type: 'success', result: '{}' })
        const previewRes = await requestChatData(
            { formated: [{ role: 'user', content: 'Hi' }], bias: {}, tools: [], chatId: 'gen-prev', previewBody: true },
            'model',
        )
        expect(previewRes.type).toBe('success')
        expect(get(requestStatuses).size).toBe(0)
    })
})
