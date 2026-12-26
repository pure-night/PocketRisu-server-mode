import { beforeEach, describe, expect, test, vi } from 'vitest'

const mocks = vi.hoisted(() => ({ core: true, get: vi.fn(), put: vi.fn() }))
vi.mock('../globalApi.svelte', () => ({ forageStorage: { getPluginCode: mocks.get, putPluginCode: mocks.put } }))
vi.mock('../core/coreFlag', () => ({ isCoreRuntime: () => mocks.core }))

import { getPluginCode, loadPluginCodes, pluginCodeAtHand, pluginListView, realPluginEntry, storePluginCode, withPluginCode } from './pluginCode'

const ref = (sha256: string) => ({ sha256, length: 4 })
const v3 = (over: object): any => ({ name: 'p', version: '3.0', ...over })

beforeEach(async () => {
    mocks.core = true
    mocks.get.mockReset().mockImplementation(async (sha: string) => `code ${sha}`)
    mocks.put.mockReset().mockImplementation(async (code: string) => ({ sha256: `sha(${code})`, length: code.length }))
    await loadPluginCodes([])
})

describe('reading plugin code', () => {
    test('asks the server once and the core keeps it', async () => {
        const plugin = v3({ scriptRef: ref('a') })
        expect(await Promise.all([getPluginCode(plugin), getPluginCode(plugin)])).toEqual(['code a', 'code a'])
        expect(mocks.get).toHaveBeenCalledTimes(1)
        expect(pluginCodeAtHand(plugin)).toBe('code a')
        await loadPluginCodes([])
        expect(pluginCodeAtHand(plugin)).toBeUndefined()
    })

    test('the core loads the code of enabled plugins, and all of it for a v2 plugin', async () => {
        const list = [v3({ scriptRef: ref('on'), enabled: true }), v3({ scriptRef: ref('off'), enabled: false })]
        await loadPluginCodes(list)
        expect(list.map(pluginCodeAtHand)).toEqual(['code on', undefined])
        const two = { name: 'two', version: '2.1', script: 'x', enabled: true }
        await loadPluginCodes([...list, two])
        expect(list.map(pluginCodeAtHand)).toEqual(['code on', 'code off'])
        expect(mocks.get).toHaveBeenCalledTimes(2)
        mocks.core = false
        await loadPluginCodes([v3({ scriptRef: ref('client'), enabled: true })])
        expect(mocks.get).toHaveBeenCalledTimes(2)
    })

    test('a client does not hold on to it', async () => {
        mocks.core = false
        const plugin = v3({ scriptRef: ref('a') })
        expect(await getPluginCode(plugin)).toBe('code a')
        expect(pluginCodeAtHand(plugin)).toBeUndefined()
    })

    test('withPluginCode gives the plugin its usual shape', async () => {
        const plugin = v3({ scriptRef: ref('a'), realArg: { k: 1 } })
        expect(await withPluginCode(plugin)).toEqual(v3({ script: 'code a', realArg: { k: 1 } }))
        expect(plugin.scriptRef).toEqual(ref('a'))
        const inline = v3({ script: 'x' })
        expect(await withPluginCode(inline)).toBe(inline)
    })

    test('a failed load is not remembered', async () => {
        mocks.get.mockRejectedValueOnce(new Error('offline'))
        const plugin = v3({ scriptRef: ref('a') })
        await expect(getPluginCode(plugin)).rejects.toThrow('offline')
        expect(await getPluginCode(plugin)).toBe('code a')
    })
})

describe('storePluginCode', () => {
    test('swaps inline v3 code for the reference and leaves the rest', async () => {
        const list = [v3({ script: 'new' }), v3({ scriptRef: ref('a') }), { name: 'two', version: '2.1', script: 'keep' }]
        await storePluginCode(list)
        expect(list).toEqual([v3({ scriptRef: { sha256: 'sha(new)', length: 3 } }), v3({ scriptRef: ref('a') }), { name: 'two', version: '2.1', script: 'keep' }])
        expect(mocks.put).toHaveBeenCalledTimes(1)
        expect(pluginCodeAtHand(list[0])).toBe('new')
        await storePluginCode(undefined)
    })

    test('code stays inline when the server does not take it', async () => {
        vi.spyOn(console, 'warn').mockImplementationOnce(() => {})
        mocks.put.mockRejectedValueOnce(new Error('423'))
        const plugin = v3({ script: 'new' })
        await storePluginCode([plugin])
        expect(plugin).toEqual(v3({ script: 'new' }))
    })

    test('a version installed during the upload is not replaced by the older one', async () => {
        const plugin = v3({ script: 'one' })
        mocks.put.mockImplementationOnce(async () => { plugin.script = 'two'; return ref('one') })
        await storePluginCode([plugin])
        expect(plugin).toEqual(v3({ script: 'two' }))
    })
})

describe('the list v2 plugins see', () => {
    test('has every script, stays live, and writes back without views', async () => {
        const list = [v3({ scriptRef: ref('a'), realArg: { k: 1 } }), { name: 'two', version: '2.1', script: 'x' }] as any[]
        await getPluginCode(list[0])
        const seen = pluginListView(list)
        expect(seen.map((p) => p.script)).toEqual(['code a', 'x'])
        expect(Object.keys(seen[0])).toEqual(['name', 'version', 'script', 'realArg'])
        expect(JSON.parse(JSON.stringify(seen))[0]).toEqual(v3({ script: 'code a', realArg: { k: 1 } }))
        expect('scriptRef' in seen[0]).toBe(false)
        seen[0].realArg.k = 2
        expect(list[0].realArg.k).toBe(2)
        const back = seen.filter((p) => p.version === '3.0').map(realPluginEntry)
        expect(back[0]).toBe(list[0])
        seen.push(seen[0])
        expect(list[2]).toBe(list[0])
        seen[0].script = 'mine'
        expect(list[0]).toEqual(v3({ script: 'mine', realArg: { k: 2 } }))
    })
})
