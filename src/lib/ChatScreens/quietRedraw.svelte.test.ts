import { expect, test, vi } from 'vitest'
import { mount, tick, unmount } from 'svelte'
import { displayRecovered } from 'src/ts/core/pluginUiClient'
import ChatBody from './ChatBody.svelte'

let drawn = '<b>regex</b>'
let hold: Promise<void> | null = null
vi.mock('src/ts/core/pluginUiClient', async () => {
    const { writable } = await import('svelte/store')
    return { displayRecovered: writable(0), chatDisplayLookup: () => undefined }
})
vi.mock('src/ts/stores.svelte', () => ({ DBState: { db: {} } }))
vi.mock('src/ts/translator/translator', () => ({}))
vi.mock('src/ts/parser/parser.svelte', () => ({
    ParseMarkdown: async () => { await hold; return drawn },
    addMetadataToElement: (s: string) => s,
    trimMarkdown: (s: string) => s,
    resolveInlayPlaceholders: vi.fn(),
}))
vi.mock('src/ts/util', () => ({ sleep: vi.fn() }))
vi.mock('src/ts/alert', () => ({ alertError: vi.fn() }))
vi.mock('src/ts/process/modules', () => ({}))
vi.mock('src/ts/storage/database.svelte', () => ({}))
vi.mock('src/ts/globalApi.svelte', () => ({}))
vi.mock('src/ts/process/generationState', () => ({ doingChat: {} }))

const settle = async () => {
    for (let i = 0; i < 5; i++) {
        await new Promise(resolve => setTimeout(resolve, 5))
        await tick()
    }
}

test('a returned connection leaves equal messages alone and swaps changed ones without a blank', async () => {
    const target = document.createElement('div')
    const view = mount(ChatBody, { target, props: { character: 'c', msgDisplay: 'text', role: 'char',
        translated: false, translating: false, retranslate: false, modelShortName: '' } })
    try {
        await settle()
        const node = target.querySelector('b')
        expect(node?.textContent).toBe('regex')

        displayRecovered.set(1)
        await settle()
        expect(target.querySelector('b')).toBe(node)

        let release = () => {}
        hold = new Promise(resolve => { release = resolve })
        drawn = '<b>regex and plugin</b>'
        displayRecovered.set(2)
        await settle()
        expect(target.querySelector('b')).toBe(node)
        release()
        await settle()
        expect(target.textContent).toBe('regex and plugin')
    } finally {
        await unmount(view)
    }
})
