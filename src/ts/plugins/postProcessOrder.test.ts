import { beforeEach, expect, test, vi } from 'vitest'

const state = vi.hoisted(() => ({ db: {} as any }))
vi.mock('src/ts/storage/database.svelte', () => ({ getDatabase: () => state.db }))

import { beginPostProcess, endPostProcess, inPostProcessOrder, isModelRequest, notePluginModelCall, setPostProcessOrder, setPostProcessOwner, setPostProcessTogether } from './postProcessOrder'

const of = (plugin: string) => {
    const func = () => plugin
    setPostProcessOwner(func, plugin)
    return func
}
// One plugin per step reads as its name, plugins running together as 'a+b'.
const names = (steps: (() => string)[][][]) => steps.map(step => step.map(funcs => funcs.map(func => func()).join(',')).join('+'))

beforeEach(() => {
    endPostProcess()
    state.db = { pluginPostOrderOn: true }
})

test('every plugin called joins at the end, and the chosen order is used', () => {
    const [a, b, c] = ['a', 'b', 'c'].map(of)
    expect(names(inPostProcessOrder([b, a]))).toEqual(['b', 'a'])
    setPostProcessOrder(['a', 'b'])
    expect(names(inPostProcessOrder([c, b, a]))).toEqual(['a', 'b', 'c'])
    expect(state.db.pluginPostOrder).toEqual(['a', 'b', 'c'])
})

test('a plugin that calls a model for a reply is marked without moving', () => {
    const [a, b] = ['a', 'b'].map(of)
    for (const func of inPostProcessOrder([a, b]).flat(2)) beginPostProcess(func)
    notePluginModelCall('a')
    notePluginModelCall('a')
    expect(state.db).toMatchObject({ pluginPostOrder: ['a', 'b'], pluginPostLlm: ['a'] })
})

test('a model call without a listener, or while the next request is prepared, does not count', () => {
    const a = of('a')
    notePluginModelCall('a')
    beginPostProcess(a)
    endPostProcess()
    notePluginModelCall('a')
    expect(state.db.pluginPostLlm).toBeUndefined()
})

test('listeners of one plugin stay in order, ones without a plugin run last', () => {
    const first = () => 'a1', second = () => 'a2', unknown = () => '?', b = of('b')
    setPostProcessOwner(first, 'a')
    setPostProcessOwner(second, 'a')
    state.db.pluginPostOrder = ['b', 'a']
    expect(names(inPostProcessOrder([unknown, first, second, b]))).toEqual(['b', 'a1,a2', '?'])
})

test('a plugin set to run together joins the step of the one above it', () => {
    const [a, b, c, d] = ['a', 'b', 'c', 'd'].map(of)
    inPostProcessOrder([a, b, c, d])
    setPostProcessTogether('c', true)
    expect(names(inPostProcessOrder([a, b, c, d]))).toEqual(['a', 'b+c', 'd'])
    setPostProcessTogether('d', true)
    expect(names(inPostProcessOrder([a, b, c, d]))).toEqual(['a', 'b+c+d'])
    // At the top there is nothing to run together with.
    setPostProcessOrder(['c', 'a', 'b', 'd'])
    expect(names(inPostProcessOrder([a, b, c, d]))).toEqual(['c', 'a', 'b+d'])
    setPostProcessTogether('d', false)
    expect(names(inPostProcessOrder([a, b, c, d]))).toEqual(['c', 'a', 'b', 'd'])
})

test('while the order is off, listeners run one by one as registered', () => {
    const [a, b, c] = ['a', 'b', 'c'].map(of)
    Object.assign(state.db, { pluginPostOrderOn: false, pluginPostOrder: ['b', 'a'], pluginPostTogether: ['a'] })
    expect(names(inPostProcessOrder([c, a, b]))).toEqual(['c', 'a', 'b'])
    // The order itself is kept, and new plugins still join it.
    state.db.pluginPostOrderOn = true
    expect(names(inPostProcessOrder([c, a, b]))).toEqual(['b+a', 'c'])
})

test('a plugin that is off keeps its step, a removed one does not', () => {
    const [a, c] = ['a', 'c'].map(of)
    Object.assign(state.db, { pluginPostOrder: ['a', 'b', 'c'], pluginPostTogether: ['c'], plugins: [{ name: 'a' }, { name: 'b' }, { name: 'c' }] })
    expect(names(inPostProcessOrder([a, c]))).toEqual(['a', 'c'])
    state.db.plugins.splice(1, 1)
    expect(names(inPostProcessOrder([a, c]))).toEqual(['a+c'])
})

test('a plugin that is not on screen keeps a place at the end', () => {
    state.db.pluginPostOrder = ['gone', 'a', 'b']
    setPostProcessOrder(['b', 'a'])
    expect(state.db.pluginPostOrder).toEqual(['b', 'a', 'gone'])
})

test('language model requests are told apart from other requests', () => {
    const chat = { model: 'm', messages: [{ role: 'user', content: 'q' }] }
    const yes: [string, unknown][] = [
        ['https://x/v1/chat/completions', JSON.stringify(chat)],
        ['https://x/v1/messages', new TextEncoder().encode(JSON.stringify(chat))],
        ['https://x/v1/chat/completions', chat],
        ['https://x/models/g:generateContent?key=k', JSON.stringify({ contents: [] })],
        ['https://x/v1/responses', JSON.stringify({ input: 'q' })],
        ['https://x/v1/completions', JSON.stringify({ prompt: 'q' })],
    ]
    const no: [string, unknown][] = [
        ['https://x/v1/embeddings', JSON.stringify({ model: 'e', input: 'q' })],
        ['https://x/v1/images/generations', JSON.stringify({ model: 'i', prompt: 'cat' })],
        ['https://x/ai/generate-image', JSON.stringify({ input: 'cat', action: 'generate' })],
        ['https://x/file', undefined],
        ['https://x/upload', 'not json'],
        ['https://x/upload', 'null'],
    ]
    for (const [url, body] of yes) expect(isModelRequest(url, { body }), url).toBe(true)
    for (const [url, body] of no) expect(isModelRequest(url, { body }), url).toBe(false)
    expect(isModelRequest('https://x', undefined)).toBe(false)
})
