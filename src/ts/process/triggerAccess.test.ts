import { expect, test, vi } from 'vitest'

vi.mock('../parser/parser.svelte', () => ({ hasher: vi.fn(), risuChatParser: (text: string) => text }))
vi.mock('../parser/chatML', () => ({ parseChatML: vi.fn() }))
vi.mock('../alert', () => ({ alertConfirm: vi.fn(), alertError: vi.fn(), alertInput: vi.fn(), alertNormal: vi.fn(), alertSelect: vi.fn() }))
vi.mock('../globalApi.svelte', () => ({ fetchNative: vi.fn(), readImage: vi.fn() }))
vi.mock('../tokenizer', () => ({ tokenize: vi.fn() }))
vi.mock('../util', () => ({ parseKeyValue: () => [], sleep: vi.fn() }))
vi.mock('../storage/database.svelte', () => ({
    getCurrentCharacter: vi.fn(() => ({})),
    getCurrentChat: vi.fn(() => ({ message: [] })),
    getDatabase: vi.fn(() => ({ characters: [], templateDefaultVariables: '' })),
    setCurrentCharacter: vi.fn(),
    setDatabase: vi.fn(),
}))
vi.mock('../stores.svelte', async () => {
    const { writable } = await import('svelte/store')
    return {
        DBState: { db: {} },
        ReloadChatPointer: writable({}),
        ReloadGUIPointer: writable(0),
        CurrentTriggerIdStore: writable(null),
        selectedCharID: writable(0),
    }
})
vi.mock('./modules', () => ({ getModuleLorebooks: () => [], getModuleTriggers: () => [] }))
vi.mock('./command', () => ({ processMultiCommand: vi.fn() }))
vi.mock('./infunctions', () => ({ calcString: vi.fn() }))
vi.mock('./triggerOrigin', () => ({ getTriggerOrigin: vi.fn(), setTriggerOriginChat: vi.fn() }))
vi.mock('./files/inlays', () => ({ getInlayAsset: vi.fn(), writeInlayImage: vi.fn() }))
vi.mock('./lorebook.svelte', () => ({ loadLoreBookV3Prompt: vi.fn() }))
vi.mock('./memory/hypamemory', () => ({ HypaProcesser: vi.fn() }))
vi.mock('./request/request', () => ({ requestChatData: vi.fn() }))
vi.mock('./request/shared', () => ({ collectStreamingText: vi.fn() }))
vi.mock('./stableDiff', () => ({ generateAIImage: vi.fn() }))

const { runLuaEditTrigger } = await import('./scriptings')
const { runTrigger } = await import('./triggers')

// Showing a message runs both on the stored character. One wrote `false` and
// the other the character's own setting onto its triggers, so the saved value
// kept flipping and every flip was another save to collide with.
test.each([true, false])('showing a message leaves the stored triggers alone (lowLevelAccess %s)', async (lowLevelAccess) => {
    const char = {
        type: 'character',
        chaId: 'c',
        lowLevelAccess: !lowLevelAccess,
        defaultVariables: '',
        chats: [{ message: [] }],
        chatPage: 0,
        triggerscript: [{ comment: '', type: 'start', conditions: [], effect: [], lowLevelAccess }],
    } as any
    const before = JSON.stringify(char)

    await runLuaEditTrigger(char, 'editdisplay', 'text')
    expect(JSON.stringify(char)).toBe(before)

    await runTrigger(char, 'display', { chat: char.chats[0], displayMode: true, displayData: 'text' })
    expect(JSON.stringify(char)).toBe(before)
})
