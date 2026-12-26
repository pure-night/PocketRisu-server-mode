import { afterEach, beforeEach, expect, test, vi } from 'vitest'

const state = vi.hoisted(() => ({ db: { characters: [] as any[] } as any, chatOutput: new Set<any>() }))
vi.mock('../stores.svelte', () => ({ DBState: state }))
vi.mock('../plugins/plugins.svelte', () => ({ pluginV2: state }))
vi.mock('src/ts/storage/database.svelte', () => ({ getDatabase: () => state.db }))

import { runChatOutputListeners } from './chatOutputListeners.svelte'
import { setPostProcessOwner } from '../plugins/postProcessOrder'

const makeChar = (id: string) => ({ chaId: id, chats: [{ id: `${id}-chat`, message: [
    { role: 'user', data: 'hi', chatId: 'in' }, { role: 'char', data: 'original', chatId: 'out' },
] }] })
const run = () => {
    const char = state.db.characters[0]
    return runChatOutputListeners(char, char.chats[0], 0, 0, 1)
}
const textOf = (event: any) => event.chat.message[event.messageIndex]?.data

beforeEach(() => {
    state.db = { characters: [makeChar('a'), makeChar('b')] }
    state.chatOutput.clear()
})
afterEach(() => { vi.restoreAllMocks() })

test('a listener sees what the one before it saved', async () => {
    const seen: string[] = []
    state.chatOutput.add(async (e: any) => {
        seen.push(textOf(e))
        const chat = structuredClone(e.chat)
        chat.message[e.messageIndex].data = 'corrected'
        state.db.characters[e.characterIndex].chats[e.chatIndex] = chat
    })
    state.chatOutput.add(async (e: any) => {
        seen.push(textOf(e), e.char.chats[0].message[1].data)
        e.chat.message[e.messageIndex].data = 'only its own copy'
    })
    state.chatOutput.add(async (e: any) => { seen.push(textOf(e)) })
    await run()
    expect(seen).toEqual(['original', 'corrected', 'corrected', 'corrected'])
})

test('the reply is followed when characters, chats or messages move', async () => {
    let second: any
    state.chatOutput.add(async () => {
        const [a, b] = state.db.characters
        a.chats.unshift({ id: 'new', message: [] })
        a.chats[1].message.splice(0, 1)
        state.db.characters = [b, a]
    })
    state.chatOutput.add(async (e: any) => { second = e })
    await run()
    expect(second).toMatchObject({ characterIndex: 1, chatIndex: 1, messageIndex: 0, char: { chaId: 'a' }, chat: { id: 'a-chat' } })
    expect(textOf(second)).toBe('original')
})

test('a deleted reply is reported as gone, a deleted chat ends the run', async () => {
    const later = vi.fn()
    state.chatOutput.add(async () => { state.db.characters[0].chats[0].message.pop() })
    state.chatOutput.add(later)
    state.chatOutput.add(async () => { state.db.characters[0].chats = [] })
    const never = vi.fn()
    state.chatOutput.add(never)
    await run()
    expect(later.mock.calls[0][0].messageIndex).toBe(-1)
    expect(never).not.toHaveBeenCalled()
})

test('a failing or unloaded listener does not stop the rest', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const unloaded = vi.fn(), last = vi.fn()
    state.chatOutput.add(async () => { state.chatOutput.delete(unloaded); throw new Error('broken') })
    state.chatOutput.add(unloaded)
    state.chatOutput.add(last)
    await run()
    expect(unloaded).not.toHaveBeenCalled()
    expect(last).toHaveBeenCalledOnce()
})

test('plugins set to run together start at once, the next step waits for all of them', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {})
    const log: string[] = []
    let release = () => {}
    const gate = new Promise<void>(resolve => { release = resolve })
    const add = (name: string, work: (e: any) => Promise<void>) => {
        const listener = async (e: any) => { log.push(`${name}:${textOf(e)}`); await work(e); log.push(`${name} done`) }
        setPostProcessOwner(listener, name)
        state.chatOutput.add(listener)
    }
    state.db.pluginPostOrderOn = true
    state.db.pluginPostOrder = ['slow', 'quick', 'broken', 'next']
    state.db.pluginPostTogether = ['quick', 'broken']
    add('slow', async () => { await gate })
    add('quick', async () => {
        await Promise.resolve()
        state.db.characters[0].chats[0].message[1].data = 'corrected'
        setTimeout(release, 5)
    })
    add('broken', async () => { throw new Error('broken') })
    add('next', async () => {})
    await run()
    expect(log).toEqual(['slow:original', 'quick:original', 'broken:original', 'quick done', 'slow done', 'next:corrected', 'next done'])
})
