import { expect, test, vi } from 'vitest'
import type { Chat } from '../../storage/database.svelte'
import { emptyModelBinding } from '../../preset/types'
import { requestChatDataMain } from './request'

const adapter = vi.hoisted(() => vi.fn(async () => ({ text: 'ok' })))
vi.mock('../../preset/adapter', () => ({ sendGoogleChatRequest: adapter }))
vi.mock('../../requestLog', () => ({
    createRequestLogScope: () => ({ wrap: vi.fn(), setUsage: vi.fn(), close: vi.fn() }),
}))
vi.mock('../../storage/database.svelte', () => ({
    getDatabase: () => ({
        showRequestStatus: false,
        modelPresets: ['A', 'B'].map(id => ({
            id, name: id, promptCaching: { enabled: true },
            profileSnapshot: { adapterKind: 'google-gemini', modelId: id, schema: [], auth: { kind: 'x-goog-api-key' }, capabilities: ['cache'] },
        })),
    }),
    getCurrentChat: () => chat('A'),
}))
vi.mock('../../model/modellist', () => import('../../model/types'))
vi.mock('../../status/requestStatus', () => ({ setStatusTokenCounter: vi.fn() }))
vi.mock('../../../lang', () => ({}))
vi.mock('../../globalApi.svelte', () => ({}))
vi.mock('../../parser/parser.svelte', () => ({ risuChatParser: vi.fn() }))
vi.mock('../../plugins/plugins.svelte', () => ({}))
vi.mock('../../tokenizer', () => ({}))
vi.mock('../../util', () => ({}))
vi.mock('../mcp/mcp', () => ({}))
vi.mock('../models/nai', () => ({}))
vi.mock('../prompt', () => ({}))
vi.mock('../stringlize', () => ({}))
vi.mock('../templates/chatTemplate', () => ({}))
vi.mock('../transformers', () => ({}))
vi.mock('../triggers', () => ({}))
vi.mock('./anthropic', () => ({}))
vi.mock('./google', () => ({}))
vi.mock('./openAI/requests', () => ({}))
vi.mock('./shared', () => ({}))
vi.mock('./jobFetch', () => ({}))

function chat(id: string): Chat {
    return {
        id: `chat-${id}`, message: [], name: id, note: '', localLore: [], useModelPreset: true,
        modelBinding: { ...emptyModelBinding(), main: id },
    }
}

test('plugin preset and cache use the same phone chat without moving the core selection', async () => {
    vi.stubGlobal('safeStructuredClone', structuredClone)
    try {
        for (const target of [chat('B'), undefined]) {
            const result = await requestChatDataMain({ formated: [], bias: {} }, 'model', null, target)
            expect(result).toMatchObject({ type: 'success', result: 'ok' })
        }
        expect(adapter.mock.calls).toMatchObject([
            [{ id: 'B' }, { cache: { chatKey: 'chat-B', presetId: 'B' } }, undefined],
            [{ id: 'A' }, { cache: { chatKey: 'chat-A', presetId: 'A' } }, undefined],
        ])
    } finally {
        vi.unstubAllGlobals()
    }
})
