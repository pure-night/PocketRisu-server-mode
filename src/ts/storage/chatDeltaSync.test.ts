import { describe, expect, test, vi } from 'vitest'
import { assembleChat, createChatDeltaSync, type ChatCopyStore, type ChatDeltaTransport } from './chatDeltaSync'
import { messageFingerprints, prefixFingerprint } from './chatFingerprint'
import { createRequire } from 'node:module'

const { encodeChatSync } = createRequire(import.meta.url)('../../../server/node/chat-sync.cjs')

const msg = (i: number, data = `message ${i}`) => ({ role: (i % 2 ? 'char' : 'user') as 'char' | 'user', data, chatId: `m${i}`, time: i })
const chatOf = (n: number, extra: Record<string, unknown> = {}) => ({ id: 'chat', name: 'Chat', note: '', localLore: [], fmIndex: -1, message: Array.from({ length: n }, (_, i) => msg(i)), ...extra }) as any

// A fake server holding one chat that verifies prefixes exactly like server.cjs.
function fakeServer(initial: any) {
    let stored = structuredClone(initial)
    const answers: any[] = []
    const matches = (base: { count: number, fp: string }) =>
        base.count <= stored.message.length && prefixFingerprint(messageFingerprints(stored.message.slice(0, base.count)), base.count) === base.fp
    const transport: ChatDeltaTransport = {
        fetchChatContentDelta: vi.fn(async (_a, _i, _c, copy) => {
            if (!copy) return { chat: structuredClone(stored) }
            const answer = structuredClone(encodeChatSync(stored, { messages: copy.fingerprints.map((fp) => fp.slice(0, 8)).join(''), fields: copy.fields }))
            answers.push(answer)
            return { chat: assembleChat(copy, answer) }
        }),
        saveChatContentDelta: vi.fn(async (_a, _i, _c, chat, base) => {
            const body = structuredClone(chat)
            if (base) {
                if (!matches(base)) return 'base-mismatch' as const
                body.message = stored.message.slice(0, base.count).concat(body.message)
            }
            stored = body
            return 'ok' as const
        }),
    }
    return { transport, answers, get stored() { return stored }, set stored(v) { stored = v } }
}

function memoryCopies(): ChatCopyStore & { map: Map<string, any> } {
    const map = new Map<string, any>()
    return { map, get: async (k) => (map.has(k) ? structuredClone(map.get(k)) : null), put: async (k, c) => { map.set(k, structuredClone(c)) } }
}

const settle = () => new Promise((r) => setTimeout(r, 0))

describe('chat delta sync — loading', () => {
    test('first open fetches the whole chat and keeps a copy, of short chats too', async () => {
        const server = fakeServer(chatOf(2))
        const copies = memoryCopies()
        const sync = createChatDeltaSync(server.transport, copies)
        const chat = await sync.fetchChat('char', 0, 'chat')
        expect(chat).toEqual(server.stored)
        expect((server.transport.fetchChatContentDelta as any).mock.calls[0][3]).toBeNull()
        await settle()
        expect(copies.map.get('char|chat')).toEqual(server.stored)
    })

    test('reopening with a copy receives only the new messages and assembles the full chat', async () => {
        const server = fakeServer(chatOf(60))
        const copies = memoryCopies()
        const sync = createChatDeltaSync(server.transport, copies)
        await sync.fetchChat('char', 0, 'chat'); await settle()
        server.stored = { ...server.stored, note: 'changed note', message: [...server.stored.message, msg(60), msg(61)] }
        const fetched = await createChatDeltaSync(server.transport, copies).fetchChat('char', 0, 'chat')
        const answer = server.answers.at(-1)
        expect(answer.messages).toEqual([[0, 60], msg(60), msg(61)])
        expect(answer.fields).toEqual({ note: 'changed note' })
        expect(fetched).toEqual(server.stored)
    })

    test.each<[string, (messages: any[]) => void, number]>([
        ['last message rerolled', (m) => { m[59] = msg(59, 'rerolled') }, 1],
        ['last message removed', (m) => { m.pop() }, 0],
        ['older messages edited', (m) => { m[0] = msg(0, 'edited'); m[40] = msg(40, 'edited') }, 2],
        ['message inserted', (m) => { m.splice(20, 0, msg(80)) }, 1],
        ['order changed', (m) => { m.reverse() }, 0],
        ['message repeated', (m) => { m.push({ ...m[3] }) }, 1],
        ['everything removed', (m) => { m.length = 0 }, 0],
    ])('%s: only that is received', async (_name, change, received) => {
        const server = fakeServer(chatOf(60, { scriptstate: { $hp: 1 }, localLore: [{ key: 'a' }] }))
        const copies = memoryCopies()
        await createChatDeltaSync(server.transport, copies).fetchChat('char', 0, 'chat'); await settle()
        change(server.stored.message)
        const sync = createChatDeltaSync(server.transport, copies)
        const fetched = await sync.fetchChat('char', 0, 'chat')
        expect(fetched).toEqual(server.stored)
        expect(new Set(fetched!.message).size).toBe(fetched!.message.length)
        const answer = server.answers.at(-1)
        expect(answer.messages.filter((entry: unknown) => !Array.isArray(entry))).toHaveLength(received)
        expect(answer.fields).toEqual({})
        await settle()
        if (fetched!.message.length === 0) return
        // The new copy and what a save compares with are the assembled chat.
        expect(copies.map.get('char|chat')).toEqual(server.stored)
        await sync.saveChat('char', 0, 'chat', { ...structuredClone(fetched)!, message: [...fetched!.message, msg(99)] })
        expect((server.transport.saveChatContentDelta as any).mock.calls.at(-1)[4].count).toBe(fetched!.message.length)
    })

    test('a field changed, added or removed on the server', async () => {
        const server = fakeServer(chatOf(3, { scriptstate: { $hp: 1 }, hypaV3Data: { summaries: [1] } }))
        const copies = memoryCopies()
        await createChatDeltaSync(server.transport, copies).fetchChat('char', 0, 'chat'); await settle()
        const { hypaV3Data: _gone, ...rest } = server.stored
        server.stored = { ...rest, scriptstate: { $hp: 2 }, folderId: null }
        expect(await createChatDeltaSync(server.transport, copies).fetchChat('char', 0, 'chat')).toEqual(server.stored)
    })

    test('an answer that does not add up to the chat on the server is refused', () => {
        const chat = chatOf(3)
        const copy = { chat, fingerprints: messageFingerprints(chat.message), fields: {} }
        const answer = encodeChatSync(chat, { messages: copy.fingerprints.map((fp) => fp.slice(0, 8)).join('') })
        expect(assembleChat(copy, answer).message).toEqual(chat.message)
        expect(() => assembleChat({ ...copy, chat: chatOf(2) }, answer)).toThrow('does not fit')
    })

    test('a broken local store never blocks loading', async () => {
        const server = fakeServer(chatOf(60))
        const broken: ChatCopyStore = { get: async () => { throw new Error('quota') }, put: async () => { throw new Error('quota') } }
        expect(await createChatDeltaSync(server.transport, broken).fetchChat('char', 0, 'chat')).toEqual(server.stored)
    })
})

describe('chat delta sync — saving', () => {
    async function opened(n = 60) {
        const server = fakeServer(chatOf(n))
        const sync = createChatDeltaSync(server.transport, memoryCopies())
        const chat = await sync.fetchChat('char', 0, 'chat')
        return { server, sync, chat: structuredClone(chat)! }
    }
    const lastSave = (server: ReturnType<typeof fakeServer>) => (server.transport.saveChatContentDelta as any).mock.calls.at(-1)

    test('refuses unloaded chats but still saves a deliberate clear', async () => {
        const { server, sync, chat } = await opened(4)
        for (const incomplete of [{ _stub: true }, { _placeholder: true, message: [] }, { message: undefined }]) {
            await expect(sync.saveChat('char', 0, 'chat', { ...chat, ...incomplete } as any)).rejects.toThrow('unloaded')
        }
        expect(server.transport.saveChatContentDelta).not.toHaveBeenCalled()
        expect(server.stored.message).toHaveLength(4)
        await sync.saveChat('char', 0, 'chat', { ...chat, message: [] })
        expect(server.stored.message).toEqual([])
    })

    test('appended messages go out alone and the server ends up with the whole chat', async () => {
        const { server, sync, chat } = await opened()
        chat.message.push(msg(60), msg(61))
        await sync.saveChat('char', 0, 'chat', chat)
        const [, , , body, base] = lastSave(server)
        expect(base.count).toBe(60)
        expect(body.message).toHaveLength(2)
        expect(server.stored).toEqual(chat)
    })

    test('a reroll (last message replaced) sends only from the changed message', async () => {
        const { server, sync, chat } = await opened()
        chat.message[59] = msg(59, 'rerolled answer')
        await sync.saveChat('char', 0, 'chat', chat)
        const [, , , body, base] = lastSave(server)
        expect(base.count).toBe(59)
        expect(body.message.map((m: any) => m.data)).toEqual(['rerolled answer'])
        expect(server.stored).toEqual(chat)
    })

    test('deleting and editing older messages still leaves the server identical to the client', async () => {
        const { server, sync, chat } = await opened()
        chat.message.splice(10, 5)
        chat.message[2] = msg(2, 'edited early message')
        chat.scriptstate = { hp: 3 }
        await sync.saveChat('char', 0, 'chat', chat)
        expect(lastSave(server)[4].count).toBe(2)
        expect(server.stored).toEqual(chat)
    })

    test('a server that changed underneath (another device) gets a full save instead', async () => {
        const { server, sync, chat } = await opened()
        server.stored = { ...server.stored, message: server.stored.message.map((m: any, i: number) => (i === 0 ? msg(0, 'other device') : m)) }
        chat.message.push(msg(60))
        await sync.saveChat('char', 0, 'chat', chat)
        const calls = (server.transport.saveChatContentDelta as any).mock.calls
        expect(calls.at(-2)[4].count).toBe(60)
        expect(calls.at(-1)[4]).toBeNull()
        expect(server.stored).toEqual(chat)
    })

    test('a chat never loaded from the server is saved in full, then as deltas', async () => {
        const server = fakeServer({ ...chatOf(0) })
        const sync = createChatDeltaSync(server.transport, memoryCopies())
        const chat = chatOf(3)
        await sync.saveChat('char', 0, 'chat', chat)
        expect(lastSave(server)[4]).toBeNull()
        chat.message.push(msg(3))
        await sync.saveChat('char', 0, 'chat', chat)
        expect(lastSave(server)[4].count).toBe(3)
        expect(server.stored).toEqual(chat)
    })

    test('clearing the chat saves in full', async () => {
        const { server, sync, chat } = await opened()
        chat.message = []
        await sync.saveChat('char', 0, 'chat', chat)
        expect(lastSave(server)[4]).toBeNull()
        expect(server.stored.message).toEqual([])
    })
})

describe('chat delta sync — a save whose answer was lost (#114)', () => {
    test('the retry after an applied save keeps each message once', async () => {
        const server = fakeServer(chatOf(50))
        const sync = createChatDeltaSync(server.transport, memoryCopies())
        await sync.fetchChat('char', 0, 'chat')
        const save = server.transport.saveChatContentDelta as ReturnType<typeof vi.fn>
        const apply = save.getMockImplementation()! as ChatDeltaTransport['saveChatContentDelta']
        // The server applies the save, then the answer never arrives.
        save.mockImplementationOnce(async (...args: Parameters<ChatDeltaTransport['saveChatContentDelta']>) => {
            await apply(...args)
            throw new DOMException('No response', 'TimeoutError')
        })

        const once = { ...server.stored, message: [...server.stored.message, msg(50)] }
        await expect(sync.saveChat('char', 0, 'chat', once)).rejects.toThrow('No response')
        expect(server.stored.message).toHaveLength(51)

        const twice = { ...once, message: [...once.message, msg(51)] }
        await sync.saveChat('char', 0, 'chat', twice)
        expect(server.stored).toEqual(twice)
        expect(server.stored.message.map((m: any) => m.chatId)).toEqual(Array.from({ length: 52 }, (_, i) => `m${i}`))
    })
})

describe('chat delta sync — save ordering', () => {
    // A slow earlier save (a plugin writing an unopened chat) must not land
    // after a newer one (the autosave after the user opened and edited it).
    test('saves of the same chat reach the server in call order', async () => {
        const server = fakeServer(chatOf(3))
        const order: string[] = []
        let releaseFirst!: () => void
        const firstGate = new Promise<void>((r) => { releaseFirst = r })
        const save = server.transport.saveChatContentDelta as any
        const real = save.getMockImplementation()
        save.mockImplementation(async (a: any, i: any, c: any, chat: any, base: any) => {
            if (chat.note === 'older') await firstGate
            const out = await real(a, i, c, chat, base)
            order.push(chat.note)
            return out
        })
        const sync = createChatDeltaSync(server.transport, memoryCopies())
        const older = sync.saveChat('char', 0, 'chat', chatOf(3, { note: 'older' }))
        const newer = sync.saveChat('char', 0, 'chat', chatOf(4, { note: 'newer' }))
        await settle()
        expect(save).toHaveBeenCalledTimes(1)
        releaseFirst()
        await Promise.all([older, newer])
        expect(order).toEqual(['older', 'newer'])
        expect(server.stored.note).toBe('newer')
        expect(server.stored.message).toHaveLength(4)
    })

    test('a failed save does not block the next one, and other chats are not queued behind it', async () => {
        const server = fakeServer(chatOf(3))
        const save = server.transport.saveChatContentDelta as any
        const real = save.getMockImplementation()
        save.mockImplementationOnce(async () => { throw new Error('network') })
        const sync = createChatDeltaSync(server.transport, memoryCopies())
        const failed = sync.saveChat('char', 0, 'chat', chatOf(3, { note: 'failed' }))
        const next = sync.saveChat('char', 0, 'chat', chatOf(3, { note: 'next' }))
        await expect(failed).rejects.toThrow('network')
        await next
        expect(server.stored.note).toBe('next')

        let release!: () => void
        const gate = new Promise<void>((r) => { release = r })
        save.mockImplementation(async (a: any, i: any, c: any, chat: any, base: any) => {
            if (c === 'slow') await gate
            return real(a, i, c, chat, base)
        })
        const slow = sync.saveChat('char', 0, 'slow', chatOf(1))
        await sync.saveChat('char', 0, 'chat', chatOf(3, { note: 'unblocked' }))
        expect(server.stored.note).toBe('unblocked')
        release()
        await slow
    })
})
