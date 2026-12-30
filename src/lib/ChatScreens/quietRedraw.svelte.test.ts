import { expect, test, vi } from 'vitest'
import { mount, tick, unmount } from 'svelte'
import { displayRecovered } from 'src/ts/core/pluginUiClient'
import ChatBody from './ChatBody.svelte'
import { followAfterPress, holdScrollAfterPress, releaseScrollHold } from './scriptPress'

let drawn = '<b>regex</b>'
let hold: Promise<void> | null = null
vi.mock('src/ts/core/pluginUiClient', async () => {
    const { writable } = await import('svelte/store')
    return { displayRecovered: writable(0), chatDisplayLookup: () => undefined, serverChatDisplayActive: () => true }
})
vi.mock('src/ts/stores.svelte', () => ({ DBState: { db: {} } }))
vi.mock('src/ts/translator/translator', () => ({}))
vi.mock('src/ts/parser/parser.svelte', () => ({
    ParseMarkdown: async (text: string, _char: unknown, _mode: string, _idx: number, _cbs: unknown, display: any) => {
        if (display?.lookup) return '<em>' + await display.lookup(text) + '</em>'
        await hold
        return drawn
    },
    addMetadataToElement: (s: string) => s,
    trimMarkdown: (s: string) => s,
    resolveInlayPlaceholders: vi.fn(),
}))
let wait: Promise<void> | undefined
vi.mock('src/ts/util', () => ({ sleep: () => wait }))
vi.mock('src/ts/alert', () => ({ alertError: vi.fn() }))
vi.mock('src/ts/process/modules', () => ({}))
vi.mock('src/ts/storage/database.svelte', () => ({
    getCurrentCharacter: () => ({ chatPage: 0, chats: [{ id: 'k', streamComplete: true, message: [{ role: 'char' }] }] }),
}))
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

test.each([true, false])('the latest reply renders locally until display answers (streaming %s)', async isStreaming => {
    const target = document.createElement('div')
    let release = () => {}
    hold = new Promise(resolve => { release = resolve })
    drawn = '<b>drawn</b>'
    const view = mount(ChatBody, { target, props: { character: 'c', msgDisplay: 'reply', role: 'char', idx: 0,
        isStreaming, translated: false, translating: false, retranslate: false, modelShortName: '' } })
    try {
        await settle()
        expect(target.querySelector('em')?.textContent).toBe('reply')
        release()
        await settle()
        expect(target.textContent).toBe('drawn')
    } finally {
        release()
        hold = null
        await unmount(view)
    }
})

test('a display that answers soon never shows the undecorated reply', async () => {
    const target = document.createElement('div')
    let release = () => {}
    let elapse = () => {}
    hold = new Promise(resolve => { release = resolve })
    wait = new Promise(resolve => { elapse = resolve })
    drawn = '<b>drawn</b>'
    const view = mount(ChatBody, { target, props: { character: 'c', msgDisplay: 'reply', role: 'char', idx: 0,
        isStreaming: false, translated: false, translating: false, retranslate: false, modelShortName: '' } })
    try {
        await settle()
        expect(target.textContent).toBe('')
        release()
        await settle()
        expect(target.textContent).toBe('drawn')
        elapse()
        await settle()
        expect(target.textContent).toBe('drawn')
    } finally {
        release()
        elapse()
        hold = null
        wait = undefined
        await unmount(view)
    }
})

test('the saved copy of a previewed reply shows at once', async () => {
    const target = document.createElement('div')
    let release = () => {}
    hold = new Promise(resolve => { release = resolve })
    wait = new Promise(() => {})
    drawn = '<b>drawn</b>'
    const props = { character: 'c', msgDisplay: 'reply', role: 'char', idx: 0,
        translated: false, translating: false, retranslate: false, modelShortName: '' }
    const preview = mount(ChatBody, { target, props: { ...props, isStreaming: true } })
    await settle()
    await unmount(preview)
    const saved = mount(ChatBody, { target, props: { ...props, isStreaming: false } })
    try {
        await settle()
        expect(target.querySelector('em')?.textContent).toBe('reply')
        release()
        await settle()
        expect(target.textContent).toBe('drawn')
    } finally {
        release()
        hold = null
        wait = undefined
        await unmount(saved)
    }
})

test('a redraw keeps the drawn message until the new one is ready', async () => {
    const target = document.createElement('div')
    const shown = { html: '' }
    const props = { character: 'c', msgDisplay: 'reply', role: 'char', idx: 0, shown,
        translated: false, translating: false, retranslate: false, modelShortName: '' }
    let release = () => {}
    drawn = '<b>before</b>'
    const first = mount(ChatBody, { target, props })
    await settle()
    await unmount(first)
    hold = new Promise(resolve => { release = resolve })
    wait = new Promise(() => {})
    drawn = '<b>after</b>'
    const second = mount(ChatBody, { target, props: { ...props, msgDisplay: 'rewritten' } })
    try {
        await settle()
        expect(target.innerHTML).toContain('<b>before</b>')
        release()
        await settle()
        expect(target.textContent).toBe('after')
        expect(shown.html).toBe('<b>after</b>')
    } finally {
        release()
        hold = null
        wait = undefined
        await unmount(second)
    }
})

test('a press keeps the page in place until the user moves it, and follows a message the script wrote', () => {
    let resized = () => {}
    vi.stubGlobal('ResizeObserver', class { constructor(run: () => void) { resized = run } observe() {} disconnect() { resized = () => {} } })
    const screen = document.createElement('div')
    screen.className = 'default-chat-screen'
    screen.innerHTML = '<div><p></p><button></button></div>'
    document.body.append(screen)
    screen.scrollTo = ((o: { top: number }) => { screen.scrollTop = o.top }) as any
    const button = screen.querySelector('button')!, message = screen.querySelector('p')!
    try {
        screen.scrollTop = -60
        holdScrollAfterPress('a', button)
        expect(screen.style.overflowAnchor).toBe('none')
        screen.scrollTop = -900
        resized()
        expect(screen.scrollTop).toBe(-60)

        followAfterPress('b', message)
        expect(screen.scrollTop).toBe(-60)
        message.getBoundingClientRect = () => ({ top: 500 }) as DOMRect
        followAfterPress('a', message)
        expect(screen.scrollTop).toBe(0)

        screen.dispatchEvent(new Event('wheel'))
        screen.scrollTop = -300
        screen.dispatchEvent(new Event('scroll'))
        resized()
        expect(screen.scrollTop).toBe(-300)
        expect(screen.style.overflowAnchor).toBe('')
    } finally {
        releaseScrollHold()
        screen.remove()
        vi.unstubAllGlobals()
    }
})
