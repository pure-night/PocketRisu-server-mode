import { derived, writable } from 'svelte/store'
import { LLMFormat, LLMProvider, type LLMModel } from '../model/types'

export const localProviderNames = writable<string[]>([])
const remoteProviderNames = writable<string[]>([])
export const customProviderStore = derived(
    [localProviderNames, remoteProviderNames],
    ([local, remote]) => [...new Set([...local, ...remote])],
)

export const customV3ProviderMetaStore: LLMModel[] = []
let remoteModels = $state.raw<LLMModel[]>([])

export function pluginModels(): LLMModel[] {
    if (!remoteModels.length) return customV3ProviderMetaStore
    const localIds = new Set(customV3ProviderMetaStore.map(model => model.id))
    return [...customV3ProviderMetaStore, ...remoteModels.filter(model => !localIds.has(model.id))]
}

// Never send provider options, credentials, endpoint URLs or executable callbacks.
export function providerSnapshot() {
    const models = new Map<string, LLMModel>()
    for (const { id, name, shortName, fullName, internalID, flags, parameters, tokenizer } of customV3ProviderMetaStore) {
        models.set(id, {
            id, name, shortName, fullName, internalID, flags, parameters, tokenizer,
            provider: LLMProvider.AsIs, format: LLMFormat.Plugin,
        })
    }
    return [...models.values()]
}

export function applyProviderSnapshot(models: LLMModel[]) {
    const prefix = 'pluginmodel:::'
    remoteModels = models.filter(m => typeof m?.id === 'string' && m.id.startsWith(prefix)
        && typeof m.name === 'string' && m.format === LLMFormat.Plugin
        && Array.isArray(m.flags) && Array.isArray(m.parameters))
    remoteProviderNames.set(remoteModels.map(m => m.id.slice(prefix.length)))
}
