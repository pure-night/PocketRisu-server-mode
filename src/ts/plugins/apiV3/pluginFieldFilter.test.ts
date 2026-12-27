import { expect, test, vi } from 'vitest'
import { markCoreRuntime } from '../../core/coreFlag'
import { executePluginV3, loadV3Plugins } from './v3.svelte'
import { DBState } from '../../stores.svelte'
import { forageStorage } from '../../globalApi.svelte'
const host = vi.hoisted(() => ({api: null as any}))
vi.mock('../../process/modules', async original => ({
    ...await original<typeof import('../../process/modules')>(),
    moduleUpdate: vi.fn(),
}))
vi.mock('./factory', async original => ({
    ...await original<typeof import('./factory')>(),
    SandboxHost: class {
        constructor(api: any) { host.api = api }
        run() {}
        terminate() {}
    }
}))
vi.mock('../../core/pluginUiClient', () => ({isServerPluginUiEnabled: async () => false}))
vi.mock('../../storage/persistentKv', async original => ({
    ...await original<typeof import('../../storage/persistentKv')>(),
    readPersistentJson: async () => ({cache: [['a'.repeat(64) + '_db', true]]})
}))
vi.mock('../../parser/parser.svelte', async original => ({
    ...await original<typeof import('../../parser/parser.svelte')>(),
    hasher: async () => 'a'.repeat(64)
}))

test('filtering plugins by public script works after the server stores the code separately', async () => {
    markCoreRuntime()
    const reader = {name:'reader', version:'3.0', script:'', realArg:{}, arguments:{}}
    DBState.db.plugins = [{name:'example', version:'3.0', scriptRef:{sha256:'b'.repeat(64), length:4}}] as never
    vi.spyOn(forageStorage, 'getPluginCode').mockResolvedValue('code')
    await executePluginV3(reader as never)
    try {
        const full = await host.api.getDatabase(['plugins'])
        expect(full.plugins[0].script).toBe('code')
        const filtered = await host.api.getDatabase(['plugins'], {include:{plugins:['name','script']}})
        expect(filtered.plugins).toEqual([{name:'example', script:'code'}])
    } finally {
        await loadV3Plugins([])
    }
})
