import { beforeEach, expect, test, vi } from 'vitest'
import { postChatFile, isChatDropFile } from '../multisend'

const {
    notifyError,
    postInlayAsset,
    selectMultipleFile,
    downloadFile,
    sendChat,
    endAllGenerations,
    dbState,
} = vi.hoisted(() => ({
    notifyError: vi.fn(),
    postInlayAsset: vi.fn(),
    selectMultipleFile: vi.fn(),
    downloadFile: vi.fn(),
    sendChat: vi.fn(),
    endAllGenerations: vi.fn(),
    dbState: {
        characters: [{
            chaId: 'char-1',
            chatPage: 0,
            chats: [{
                id: 'chat-1',
                message: [] as Array<{ role: string, data: string, chatId?: string }>,
            }],
        }],
    },
}))

vi.mock('src/ts/alert', () => ({ notifyError }))
vi.mock('src/lang', () => ({ language: { poInvalidEncoding: 'Invalid UTF-8' } }))
vi.mock('src/ts/util', () => ({
    selectMultipleFile,
    BufferToText: (bytes: Uint8Array) => new TextDecoder().decode(bytes),
}))
vi.mock('../inlays', () => ({ postInlayAsset }))
vi.mock('src/ts/storage/database.svelte', () => ({
    getDatabase: () => dbState,
    setDatabase: vi.fn(),
}))
vi.mock('src/ts/stores.svelte', async () => {
    const { writable } = await import('svelte/store')
    return { selectedCharID: writable(0) }
})
vi.mock('src/ts/globalApi.svelte', () => ({ downloadFile }))
vi.mock('../../index.svelte', () => ({ sendChat }))
vi.mock('../../generationState', () => ({ endAllGenerations }))
vi.mock('../../memory/hypamemory', () => ({}))
vi.mock('src/ts/core/coreFlag', () => ({ isCoreRuntime: () => false }))
vi.mock('src/ts/platform', () => ({ isNodeServer: false }))
vi.mock('src/ts/core/coreClient', () => ({
    isServerCoreEnabled: () => false,
    sendBatch: vi.fn(),
}))

beforeEach(() => {
    vi.clearAllMocks()
    dbState.characters[0].chats[0].message = []
})

test('one unreadable image reports its filename and preserves both adjacent attachments in order', async () => {
    selectMultipleFile.mockResolvedValue(['first.png', 'broken.png', 'last.png'].map(name => ({ name, data: new Uint8Array() })))
    const failure = new Error('Failed to decode inlay image data')
    postInlayAsset.mockResolvedValueOnce('first').mockRejectedValueOnce(failure).mockResolvedValueOnce('last')

    await expect(postChatFile('')).resolves.toEqual([
        { type: 'asset', data: 'first' },
        { type: 'asset', data: 'last' },
    ])
    expect(notifyError).toHaveBeenCalledTimes(1)
    expect(notifyError).toHaveBeenCalledWith(failure, { description: 'broken.png', source: 'attachment' })
})

test('rejects invalid UTF-8 before submitting damaged .po text', async () => {
    const data = new TextEncoder().encode('msgid "X"\nmsgstr ""')
    data[7] = 0xff
    await postChatFile({ name: 'invalid.po', data })
    expect(notifyError).toHaveBeenCalledWith('Invalid UTF-8', { description: 'invalid.po', source: 'attachment' })
    expect(sendChat).not.toHaveBeenCalled()
    expect(downloadFile).not.toHaveBeenCalled()
    expect(dbState.characters[0].chats[0].message).toEqual([])
})

test('non-server .po preserves existing room history and prior entries even when a later entry fails', async () => {
    dbState.characters[0].chats[0].message = [
        { role: 'user', data: 'existing user message', chatId: 'old-1' },
        { role: 'char', data: 'existing char reply', chatId: 'old-2' },
    ]
    const poText = [
        'msgid "First line"',
        'msgstr ""',
        '',
        'msgid "Second line"',
        'msgstr ""',
        '',
        'msgid "Third line"',
        'msgstr ""',
    ].join('\n')

    let call = 0
    sendChat.mockImplementation(async (_idx: number, opts?: { onOutputMessage?: (id: string) => void }) => {
        call += 1
        if (call === 1) {
            dbState.characters[0].chats[0].message.push({ role: 'char', data: '첫 번째 번역', chatId: 'po-out-1' })
            opts?.onOutputMessage?.('po-out-1')
            return true
        }
        if (call === 2) {
            return false
        }
        dbState.characters[0].chats[0].message.push({ role: 'char', data: '세 번째 번역', chatId: 'po-out-3' })
        opts?.onOutputMessage?.('po-out-3')
        return true
    })

    const res = await postChatFile({
        name: 'story.po',
        data: new TextEncoder().encode('\uFEFF' + poText),
    })

    expect(res).toEqual([{ type: 'void' }])
    expect(sendChat).toHaveBeenCalledTimes(3)
    expect(endAllGenerations).toHaveBeenCalledTimes(3)

    // Existing room messages and all prior .po prompts/replies remain intact in order.
    const msgs = dbState.characters[0].chats[0].message
    expect(msgs[0]).toEqual({ role: 'user', data: 'existing user message', chatId: 'old-1' })
    expect(msgs[1]).toEqual({ role: 'char', data: 'existing char reply', chatId: 'old-2' })
    expect(msgs[2]).toMatchObject({ role: 'user' })
    expect(msgs[2].data).toContain('First line')
    expect(msgs[3]).toEqual({ role: 'char', data: '첫 번째 번역', chatId: 'po-out-1' })
    expect(msgs[4]).toMatchObject({ role: 'user' })
    expect(msgs[4].data).toContain('Second line')
    expect(msgs[5]).toMatchObject({ role: 'user' })
    expect(msgs[5].data).toContain('Third line')
    expect(msgs[6]).toEqual({ role: 'char', data: '세 번째 번역', chatId: 'po-out-3' })

    // Rebuilt .po contains entry 1 & 3 translations without misreading earlier messages for entry 2.
    expect(downloadFile).toHaveBeenCalledTimes(1)
    expect(downloadFile.mock.calls[0][0]).toBe('translated-story.po')
    const rebuilt = downloadFile.mock.calls[0][1] as string
    expect(rebuilt.startsWith('\uFEFFmsgid')).toBe(true)
    expect(rebuilt).toContain('msgid "First line"\nmsgstr "첫 번째 번역"')
    expect(rebuilt).toContain('msgid "Second line"\nmsgstr ""')
    expect(rebuilt).toContain('msgid "Third line"\nmsgstr "세 번째 번역"')
})

test('dropped image, audio and video names are case-insensitive and stay in the inlay pipeline', async () => {
    for (const name of ['sample.JpG', 'one.MP3', 'two.WeBm']) {
        expect(isChatDropFile({ name })).toBe(true)
        postInlayAsset.mockResolvedValueOnce(name)
        expect(await postChatFile({ name, data: new Uint8Array([1]) })).toEqual([{ type: 'asset', data: name }])
    }
    for (const name of ['preset.risup', 'char.charx', 'text.txt', 'not.png.exe']) {
        expect(isChatDropFile({ name })).toBe(false)
    }
})
