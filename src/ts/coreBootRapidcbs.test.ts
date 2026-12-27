import { test, vi, expect } from 'vitest'
import { loadCoreData } from './bootstrap'
import { loadRapidCBS } from './parser/rapidcbs'
import { loadedStore } from './stores.svelte'

vi.mock('./parser/rapidcbs', () => ({ loadRapidCBS: vi.fn(async () => {}) }))
vi.mock('./stores.svelte', async () => {
    const { writable } = await import('svelte/store')
    return { loadedStore: writable(false), selectedCharID: writable(-1), DBState: { db: { characters: [] } } }
})
vi.mock('./globalApi.svelte', () => ({
    forageStorage: {
        Init: async () => {},
        getRisuAccountImportStatus: async () => ({blocking: false}),
        getItem: async () => new Uint8Array([1]),
    },
    setPatchSyncBaseline: vi.fn(), checkCharOrder: vi.fn(),
}))
vi.mock('./storage/risuSave', () => ({ decodeRisuSave: async () => ({ characters: [] }) }))
vi.mock('./storage/database.svelte', () => ({
    setDatabase: vi.fn(), getDatabase: () => ({characters: [], formatversion: 5}),
    purgeUnsupportedGroupChats: () => 0,
}))
vi.mock('./storage/chatDraft', () => ({ sweepOrphanDrafts: vi.fn() }))
vi.mock('./plugins/plugins.svelte', () => ({ loadPlugins: vi.fn() }))
vi.mock('./model/modellist', () => ({ registerModelDynamic: vi.fn() }))
vi.mock('./process/modules', () => ({ moduleUpdate: vi.fn() }))
vi.mock('./storage/defaultPrompts', () => ({oldMainPrompt: 'old', oldJailbreak: 'old'}))
vi.mock('./util', () => ({ checkNullish: (v: unknown) => v == null }))
vi.mock('src/lang', () => ({ applyEarlyLanguage: vi.fn() }))
vi.mock('./characterArchive', () => ({}))
vi.mock('./update', () => ({}))
vi.mock('./alert', () => ({}))
vi.mock('./characterCards', () => ({}))
vi.mock('./gui/animation', () => ({}))
vi.mock('./gui/colorscheme', () => ({}))
vi.mock('./gui/guisize', () => ({}))
vi.mock('./observer.svelte', () => ({}))
vi.mock('./characters', () => ({}))
vi.mock('./hotkey', () => ({}))
vi.mock('./process/request/jobRecovery', () => ({}))
vi.mock('./storage/chatStorage', () => ({}))
vi.mock('./core/activeChat', () => ({}))

test('core initializes RapidCBS before reporting ready', async () => {
    const ready = vi.fn()
    loadedStore.subscribe(v => { if (v) ready() })
    await loadCoreData()
    expect(ready).toHaveBeenCalledOnce()
    expect(loadRapidCBS).toHaveBeenCalledBefore(ready)
})
