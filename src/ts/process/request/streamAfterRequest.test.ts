import { beforeEach, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ send: vi.fn(), core: true, after: new Set<(text: string, type: string) => any>() }))
vi.mock('../../storage/database.svelte', () => ({
    getDatabase: () => ({ requestRetrys: 0, aiModel: 'gpt-4o' }),
    getCurrentCharacter: () => undefined,
    getCurrentChat: () => ({}),
}))
vi.mock('../../plugins/plugins.svelte', () => ({ pluginV2: { replacerbeforeRequest: new Set(), replacerafterRequest: mocks.after } }))
vi.mock('../../core/coreFlag', () => ({ isCoreRuntime: () => mocks.core }))
vi.mock('../triggers', () => ({ runTrigger: vi.fn() }))
vi.mock('../../parser/parser.svelte', () => ({ risuChatParser: vi.fn(), risuUnescape: (s: string) => s }))
vi.mock('./openAI/requests', () => ({ requestOpenAI: mocks.send }))
vi.mock('../../model/modellist', async () => {
    const types = await import('../../model/types')
    return { ...types, getModelInfo: (id: string) => ({ id, flags: [], format: types.LLMFormat.OpenAICompatible }) }
})

import { requestChatData } from './request'

async function stream(parts = ['a', 'ab'], signal?: AbortSignal) {
    mocks.send.mockResolvedValueOnce({ type: 'streaming', result: new ReadableStream({
        start(c) { for (const p of parts) c.enqueue({ '0': p }); c.close() },
    }) })
    const res = await requestChatData({ formated: [{ role: 'user', content: 'q' }], bias: {}, tools: [], useStreaming: true }, 'model', signal)
    if (res.type !== 'streaming') throw new Error(res.type)
    return res.result
}
async function read(from: ReadableStream<{ [key: string]: string }>) {
    const out: string[] = [], reader = from.getReader()
    for (let r = await reader.read(); !r.done; r = await reader.read()) out.push(r.value['0'])
    return out
}

beforeEach(() => { mocks.after.clear(); mocks.core = true })

test('a complete streamed reply goes through every after-request replacer in order', async () => {
    const calls: string[] = []
    mocks.after.add(async (text, type) => { calls.push(`${text}/${type}`); return text + '1' })
    mocks.after.add(text => { calls.push(text); return text + '2' })
    expect(await read(await stream())).toEqual(['a', 'ab', 'ab12'])
    expect(calls).toEqual(['ab/model', 'ab1'])
})

test('unchanged text, an empty reply and a page outside the core add nothing', async () => {
    const same = vi.fn((text: string) => text)
    mocks.after.add(same)
    expect(await read(await stream())).toEqual(['a', 'ab'])
    expect(await read(await stream([]))).toEqual([])
    expect(same).toHaveBeenCalledOnce()
    mocks.core = false
    expect(await read(await stream())).toEqual(['a', 'ab'])
    expect(same).toHaveBeenCalledOnce()
})

test('a failing replacer leaves the text and lets the next one run', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {})
    mocks.after.add(() => { throw new Error('broken') })
    mocks.after.add(() => undefined)
    mocks.after.add(text => text + '!')
    expect(await read(await stream())).toEqual(['a', 'ab', 'ab!'])
    expect(error).toHaveBeenCalled()
    error.mockRestore()
})

test('stopping while a replacer works keeps the reply and skips the rest', async () => {
    const abort = new AbortController(), next = vi.fn()
    mocks.after.add(async () => { abort.abort(); return 'late' })
    mocks.after.add(next)
    expect(await read(await stream(['a', 'ab'], abort.signal))).toEqual(['a', 'ab'])
    expect(next).not.toHaveBeenCalled()
})
