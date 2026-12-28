import { describe, test, expect, vi } from 'vitest'
import { applyPatch, type Operation } from 'fast-json-patch'

// Stub out the heavy reactive modules so loading chatStorage.ts doesn't trigger
// unrelated $effect chains that fail in a stripped-down test environment.
// Mirror the production isChatStub semantics including the hybrid guard so
// the chat-data-loss tests below exercise the real intent.
const storage = vi.hoisted(() => ({ fetchChatContentDelta: vi.fn(), fetchChatContent: vi.fn() }))
vi.mock('../globalApi.svelte', () => ({ forageStorage: { realStorage: storage } }))
vi.mock('./database.svelte', () => ({
    isChatStub: (chat: any) => chat
        && chat._stub === true
        && !Array.isArray(chat.message),
}))

const { applyWithChatStubs, chatToStub, stubToPlaceholder, convertStubsToPlaceholders, classifyChat, ensureChatHydrated } = await import('./chatStorage')
type Chat = any
type ChatStub = any

test('backup and export cannot substitute an empty or unrelated chat for a missing one', async () => {
    const { fetchChatFromServer } = await import('./chatStorage')
    const read = (id = 'chat') => fetchChatFromServer('char', 0, id)
    expect(await read('')).toBeNull()
    expect(storage.fetchChatContent).not.toHaveBeenCalled()
    for (const invalid of [{ id: 'other', message: [] }, { id: 'chat' }, { id: 'chat', _placeholder: true, message: [] }]) {
        storage.fetchChatContent.mockResolvedValueOnce(invalid)
        expect(await read()).toBeNull()
    }
    const full = { id: 'chat', message: [] }
    storage.fetchChatContent.mockResolvedValueOnce(full)
    expect(await read()).toEqual(full)
})

// Round-trip tests for stub ↔ placeholder conversions. The server merge layer
// relies on key presence ('in' semantics) to distinguish "user cleared this
// field" from "field is absent". Both client converters must preserve key
// presence end-to-end, otherwise null clears get dropped on the way out and
// stale fullChat metadata resurfaces on the next persist.

const blankChat = (overrides: Partial<Chat> = {}): Chat => ({
    message: [],
    note: '',
    name: 'test',
    localLore: [],
    id: 'c1',
    ...overrides,
})

describe('remote module edits after a chat reload', () => {
    const path = '/characters/0/chats/0/modules/'
    test.each([
        { before: [], after: ['m'], op: { op: 'add', path: path + '0', value: 'm' } },
        { before: ['m'], after: [], op: { op: 'remove', path: path + '0' } },
        { before: ['a', 'b', 'c'], after: ['a', 'c'], op: { op: 'remove', path: path + '1' } },
    ])('applies $before → $after once, in either delivery order', ({ before, after, op }) => {
        for (const modules of [before, after]) {
            const original = blankChat({ modules: [...modules], scriptstate: { $turn: '1' } })
            const db = { characters: [{ chaId: 'bot', chats: [original] }] }
            const base = [{ chaId: 'bot', chats: [chatToStub(blankChat({ modules: [...before] }))] }]
            const patch = [op as Operation]
            applyWithChatStubs(db.characters, base, patch, () => applyPatch(db, patch, true))
            expect(db.characters[0].chats[0].modules).toEqual(after)
            expect(original.modules).toEqual(modules)
            expect(base[0].chats[0].modules).toEqual(before)
        }
    })

    test('a failed patch restores the loaded body and variables before rebase', () => {
        const original = blankChat({ modules: ['m'], message: [{ data: 'kept' }], scriptstate: { $turn: '1' } })
        const db = { characters: [{ chaId: 'bot', chats: [original] }] }
        const base = [{ chaId: 'bot', chats: [chatToStub(original)] }]
        const patch: Operation[] = [{ op: 'remove', path: path + '0' }, { op: 'remove', path: path + '1' }]
        expect(() => applyWithChatStubs(db.characters, base, patch, () => applyPatch(db, patch, true))).toThrow()
        expect(db.characters[0].chats[0]).toBe(original)
        expect(original).toMatchObject({ modules: ['m'], message: [{ data: 'kept' }], scriptstate: { $turn: '1' } })
    })
})

test('a chat list replaced while its chat loads is filled too', async () => {
    vi.stubGlobal('requestAnimationFrame', (cb: () => void) => setTimeout(cb, 0))
    const list = () => [blankChat({ _placeholder: true })]
    const before = list()
    const after = list()
    storage.fetchChatContentDelta.mockImplementation(async () => {
        await new Promise(resolve => setTimeout(resolve, 5))
        return { chat: blankChat({ message: [{ role: 'user', data: 'kept' }] }), deltaBase: null }
    })
    const first = ensureChatHydrated(before, 0, 'bot')
    await ensureChatHydrated(after, 0, 'bot')
    await first
    for (const chats of [before, after]) {
        expect(chats[0]._placeholder).toBeUndefined()
        expect(chats[0].message[0].data).toBe('kept')
    }
    vi.unstubAllGlobals()
})

describe('chatToStub', () => {
    test('preserves explicit null folderId as a key', () => {
        const stub = chatToStub(blankChat({ folderId: null as any }))
        expect('folderId' in stub).toBe(true)
        expect(stub.folderId).toBeNull()
    })

    test('omits folderId when the chat has no such key', () => {
        const stub = chatToStub(blankChat())
        expect('folderId' in stub).toBe(false)
    })

    test('preserves a non-null folderId', () => {
        const stub = chatToStub(blankChat({ folderId: 'F1' }))
        expect(stub.folderId).toBe('F1')
    })

    test('same key-presence semantics applies to modules', () => {
        expect('modules' in chatToStub(blankChat({ modules: null as any }))).toBe(true)
        expect('modules' in chatToStub(blankChat({ modules: [] }))).toBe(true)
        expect('modules' in chatToStub(blankChat())).toBe(false)
    })

    test('same key-presence semantics applies to lastDate', () => {
        expect('lastDate' in chatToStub(blankChat({ lastDate: null as any }))).toBe(true)
        expect('lastDate' in chatToStub(blankChat({ lastDate: 0 }))).toBe(true)
        expect('lastDate' in chatToStub(blankChat())).toBe(false)
    })

    test('returns input untouched when already a stub', () => {
        const stub: ChatStub = { id: 'c1', name: 't', _stub: true }
        expect(chatToStub(stub)).toBe(stub)
    })
})

describe('stubToPlaceholder', () => {
    test('preserves explicit null folderId from server', () => {
        const stub: ChatStub = {
            id: 'c1',
            name: 't',
            _stub: true,
            folderId: null as any,
        }
        const placeholder = stubToPlaceholder(stub)
        expect('folderId' in placeholder).toBe(true)
        expect(placeholder.folderId).toBeNull()
    })

    test('omits folderId when stub has no such key', () => {
        const stub: ChatStub = { id: 'c1', name: 't', _stub: true }
        const placeholder = stubToPlaceholder(stub)
        expect('folderId' in placeholder).toBe(false)
    })

    test('marks placeholder for hydration', () => {
        const stub: ChatStub = { id: 'c1', name: 't', _stub: true }
        const placeholder = stubToPlaceholder(stub)
        expect(placeholder._placeholder).toBe(true)
        expect(placeholder.fmIndex).toBe(-1)
        expect(placeholder.message).toEqual([])
    })

    test('preserves modules key (null and array)', () => {
        const nullStub: ChatStub = { id: 'c1', name: 't', _stub: true, modules: null as any }
        expect('modules' in stubToPlaceholder(nullStub)).toBe(true)
        expect(stubToPlaceholder(nullStub).modules).toBeNull()

        const arrStub: ChatStub = { id: 'c1', name: 't', _stub: true, modules: ['m1'] }
        expect(stubToPlaceholder(arrStub).modules).toEqual(['m1'])
    })
})

// The bug this branch fixes: a user clearing folderId would round-trip into
// a "remove" patch op once the placeholder dropped the null key. With key
// presence preserved end-to-end, the explicit null survives placeholder →
// stub conversion and reaches the server merge layer as a real value.
describe('chat → stub → placeholder → stub round-trip', () => {
    test('null folderId survives the full round-trip', () => {
        const original = blankChat({ folderId: null as any })
        const stub1 = chatToStub(original)
        const placeholder = stubToPlaceholder({ ...stub1, _stub: true })
        const stub2 = chatToStub(placeholder)
        expect('folderId' in stub2).toBe(true)
        expect(stub2.folderId).toBeNull()
    })

    test('null modules survives the full round-trip', () => {
        const original = blankChat({ modules: null as any })
        const stub1 = chatToStub(original)
        const placeholder = stubToPlaceholder({ ...stub1, _stub: true })
        const stub2 = chatToStub(placeholder)
        expect('modules' in stub2).toBe(true)
        expect(stub2.modules).toBeNull()
    })

    test('absent folderId stays absent through the round-trip', () => {
        const original = blankChat()
        const stub1 = chatToStub(original)
        const placeholder = stubToPlaceholder({ ...stub1, _stub: true })
        const stub2 = chatToStub(placeholder)
        expect('folderId' in stub2).toBe(false)
    })

    test('non-null folderId survives the round-trip unchanged', () => {
        const original = blankChat({ folderId: 'F1' })
        const stub1 = chatToStub(original)
        const placeholder = stubToPlaceholder({ ...stub1, _stub: true })
        const stub2 = chatToStub(placeholder)
        expect(stub2.folderId).toBe('F1')
    })
})

// Hybrid corruption: a chat with `_stub: true` AND a real message array.
// Came from v1.4.x disk corruption. The lazy-loading invariants assume
// `_stub: true` means "metadata only", so the hybrid leaks Chat fields into
// patcher diffs and trips the chat-data guard. The fix self-heals by
// excluding hybrids from isChatStub (so chatToStub strips them properly)
// and by stripping the corrupt _stub flag in convertStubsToPlaceholders
// (preserving the real message data instead of resetting to placeholder).
describe('hybrid corruption (chat with _stub:true + message)', () => {
    const hybridChat = (overrides: any = {}): any => ({
        message: [{ role: 'user', data: 'hello' }],
        note: 'old note',
        name: 'h',
        localLore: [{ key: 'k' }],
        id: 'c-hybrid',
        _stub: true,
        ...overrides,
    })

    test('classifyChat tags _stub + message as "hybrid"', () => {
        expect(classifyChat(hybridChat())).toBe('hybrid')
    })

    test('chatToStub collapses hybrid down to a real stub (drops message)', () => {
        const result = chatToStub(hybridChat()) as any
        expect(result._stub).toBe(true)
        expect('message' in result).toBe(false)
        expect('note' in result).toBe(false)
        expect('localLore' in result).toBe(false)
        expect(result.id).toBe('c-hybrid')
        expect(result.name).toBe('h')
    })

    test('convertStubsToPlaceholders keeps hybrid as a Chat with message preserved', () => {
        const [recovered] = convertStubsToPlaceholders([hybridChat()])
        // _stub flag must be gone — leaving it would re-enter the hybrid loop.
        expect((recovered as any)._stub).toBeUndefined()
        // Original message must survive — converting to a placeholder would
        // reset it to [], which IS the data-loss bug we're guarding against.
        expect(Array.isArray(recovered.message)).toBe(true)
        expect(recovered.message.length).toBe(1)
        expect(recovered.message[0].data).toBe('hello')
        expect(recovered.note).toBe('old note')
        expect(recovered.localLore.length).toBe(1)
    })

    test('convertStubsToPlaceholders still converts real stubs to placeholders', () => {
        const realStub: ChatStub = { id: 'c1', name: 't', _stub: true }
        const [result] = convertStubsToPlaceholders([realStub])
        expect((result as any)._placeholder).toBe(true)
        expect(result.message).toEqual([])
        expect(result.fmIndex).toBe(-1)
    })

    test('convertStubsToPlaceholders leaves real Chats alone', () => {
        const realChat: Chat = {
            message: [], note: '', name: 'x', localLore: [], id: 'c2',
        }
        const [result] = convertStubsToPlaceholders([realChat])
        expect(result).toBe(realChat)   // same reference, untouched
    })

    test('hybrid round-trip self-heals: convert → chatToStub → no message leakage', () => {
        // Simulate the actual v1.4.x bug path:
        //   disk → decoded chat is hybrid → convertStubsToPlaceholders → patcher diff
        const [recovered] = convertStubsToPlaceholders([hybridChat()])
        const stub = chatToStub(recovered) as any
        expect(stub._stub).toBe(true)
        expect('message' in stub).toBe(false)
        expect('note' in stub).toBe(false)
        // Once stripped, the chat-data guard would see no chat-internal field
        // ops in a baseline-vs-current diff between two of these stubs.
    })
})
