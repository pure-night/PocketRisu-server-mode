import { writable } from 'svelte/store'
import { beforeEach, expect, test, vi } from 'vitest'

const state = vi.hoisted(() => ({ db: {} as any, chat: {} as any, char: {} as any }))
vi.mock('src/lang', () => ({ language: {} }))
vi.mock('../alert', () => ({}))
vi.mock('../storage/database.svelte', () => ({
    getDatabase: () => state.db,
    getCurrentChat: () => state.chat,
    getCurrentCharacter: () => state.char,
}))
vi.mock('../globalApi.svelte', () => ({}))
vi.mock('../util', () => ({ checkPersonaBinded: () => null }))
vi.mock('./lorebook.svelte', () => ({}))
vi.mock('../media', () => ({}))
vi.mock('../rpack/rpack_js', () => ({}))
vi.mock('../stores.svelte', () => ({
    HideIconStore: writable(false), moduleBackgroundEmbedding: writable(''), ReloadGUIPointer: writable(0),
}))
vi.mock('../interchangeability', () => ({}))
vi.mock('../characterCards', () => ({}))

import { getModules, getModuleToggles, moduleUpdate } from './modules'

beforeEach(() => {
    state.db = { enabledModules: [], modules: [{ id: 'old', name: 'm', customModuleToggle: 'a=OLD' }] }
    state.chat = { modules: ['old'] }
    state.char = {}
    moduleUpdate()
})

test('a deleted module is gone although the chat still names it', () => {
    expect(getModuleToggles()).toContain('OLD')
    state.db.modules = [{ id: 'new', name: 'm', customModuleToggle: 'a=NEW' }]
    moduleUpdate()
    expect(getModules()).toEqual([])
    expect(getModuleToggles()).toBe('')
})

test('starting before the database is loaded does not throw', () => {
    state.db = {}
    state.chat = undefined
    state.char = undefined
    expect(() => moduleUpdate()).not.toThrow()
})
