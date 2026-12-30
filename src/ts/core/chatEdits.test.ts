import { describe, expect, it } from 'vitest'
import { applyChatEdits, createChatEditBaseline, diffChatEdits } from './chatEdits'

function chat(messages: any[], extra: Record<string, unknown> = {}): any {
    return { id: 'c1', name: 'room', message: messages, note: '', ...extra }
}

describe('chat edits during a core job', () => {
    it('sends only what the user changed and applies it to the core copy', () => {
        const local = chat([
            { role: 'user', data: 'hi', chatId: 'a' },
            { role: 'char', data: 'hello', chatId: 'b', swipes: ['hello', 'yo'], swipeId: 0 },
        ])
        const base = createChatEditBaseline(local)
        local.message[1].data = 'hello!'
        local.message[1].swipes[0] = 'hello!'
        local.note = 'remember this'

        const { ops, next } = diffChatEdits(base, local)
        expect(ops).toHaveLength(2)

        // Meanwhile the core added its own messages and changed the same message's other field.
        const core = chat([
            { role: 'user', data: 'hi', chatId: 'a' },
            { role: 'char', data: 'hello', chatId: 'b', swipes: ['hello', 'yo'], swipeId: 0, time: 5 },
            { role: 'user', data: 'next', chatId: 'c' },
        ], { scriptstate: { $x: 1 } })
        applyChatEdits(core, ops)
        expect(core.message[1]).toEqual({ role: 'char', data: 'hello!', chatId: 'b', swipes: ['hello!', 'yo'], swipeId: 0, time: 5 })
        expect(core.message[2].data).toBe('next')
        expect(core.note).toBe('remember this')
        expect(core.scriptstate).toEqual({ $x: 1 })

        // Nothing is sent twice.
        expect(diffChatEdits(next, local).ops).toEqual([])
    })

    it('deletes by message ID, and old rows without an ID by role and text', () => {
        const local = chat([
            { role: 'user', data: 'old' },
            { role: 'char', data: 'x', chatId: 'b' },
            { role: 'user', data: 'y', chatId: 'c' },
        ])
        const base = createChatEditBaseline(local)
        local.message = [local.message[2]]
        const { ops } = diffChatEdits(base, local)

        const core = chat([
            { role: 'char', data: 'greeting', chatId: 'g' },
            { role: 'user', data: 'old' },
            { role: 'char', data: 'x', chatId: 'b' },
            { role: 'user', data: 'y', chatId: 'c' },
        ])
        applyChatEdits(core, ops)
        expect(core.message.map((m: any) => m.data)).toEqual(['greeting', 'y'])
    })

    it('ignores what the stream and the reroll preview did on the device', () => {
        const kept = { role: 'user', data: 'q', chatId: 'a' }
        const continued = { role: 'char', data: 'partial', chatId: 'b' }
        const rerolled = { role: 'char', data: 'old reply', chatId: 'r' }
        const local = chat([kept, continued, rerolled])
        const base = createChatEditBaseline(local)
        continued.data = 'partial and more'
        local.message.splice(2, 1)
        local.message.push({ role: 'char', data: 'stream', chatId: '__core_stream__j' } as any)
        ;(local as any).isStreaming = true

        const { ops } = diffChatEdits(base, local, {
            streamedText: new WeakSet([continued]),
            removedByApp: new WeakSet([rerolled]),
            skip: (m) => String(m.chatId).startsWith('__core_stream__'),
        })
        expect(ops).toEqual([])
    })

    it('a message put in while a reply is written stays, once', () => {
        const local = chat([{ role: 'user', data: 'q', chatId: 'a' }])
        const base = createChatEditBaseline(local)
        local.message.push({ role: 'user', data: 'added' } as any)
        const { ops, next } = diffChatEdits(base, local)
        expect(ops).toMatchObject([{ kind: 'insert', message: { role: 'user', data: 'added' } }])
        expect(diffChatEdits(next, local).ops).toEqual([])

        const core = chat([{ role: 'user', data: 'q', chatId: 'a' }, { role: 'char', data: 'half', chatId: 'r' }])
        applyChatEdits(core, ops)
        applyChatEdits(core, ops)
        expect(core.message.map((m: any) => m.data)).toEqual(['q', 'half', 'added'])
    })

    it('also edits the pre-reroll copy the core restores on failure', () => {
        const local = chat([{ role: 'user', data: 'q', chatId: 'a' }, { role: 'char', data: 'r', chatId: 'b' }])
        const base = createChatEditBaseline(local)
        local.message[0].data = 'q2'
        const { ops } = diffChatEdits(base, local)

        const original = [{ role: 'user', data: 'q', chatId: 'a' }, { role: 'char', data: 'r', chatId: 'b' }]
        const core = chat([{ role: 'user', data: 'q', chatId: 'a' }])
        applyChatEdits(core, ops, [original])
        expect(core.message[0].data).toBe('q2')
        expect(original[0].data).toBe('q2')
    })

    it('skips an edit whose message the core no longer has', () => {
        const local = chat([{ role: 'char', data: 'r', chatId: 'b' }])
        const base = createChatEditBaseline(local)
        local.message[0].data = 'r2'
        const { ops } = diffChatEdits(base, local)
        const core = chat([{ role: 'user', data: 'other', chatId: 'z' }])
        expect(applyChatEdits(core, ops)).toBe(0)
        expect(core.message).toEqual([{ role: 'user', data: 'other', chatId: 'z' }])
    })

    it('never sends list metadata or the message list as chat fields', () => {
        const local = chat([])
        const base = createChatEditBaseline(local)
        local.name = 'renamed'
        ;(local as any).lastDate = 9
        expect(diffChatEdits(base, local).ops).toEqual([])
        const core = chat([{ role: 'user', data: 'x', chatId: 'a' }])
        applyChatEdits(core, [{ kind: 'chat', patch: [{ op: 'replace', path: '/message', value: [] }, { op: 'replace', path: '/name', value: 'n' }] }])
        expect(core.message).toHaveLength(1)
        expect(core.name).toBe('room')
    })
})
