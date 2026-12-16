import { beforeEach, describe, expect, test, vi } from 'vitest'

const cmdMocks = vi.hoisted(() => ({
    coreRuntime: false,
    serverCoreEnabled: true,
    isNodeServer: true,
    sendBatch: vi.fn(),
    sendTrigger: vi.fn(),
    runTrigger: vi.fn(),
    sendChat: vi.fn(),
    notifyError: vi.fn(),
    db: {
        characters: [{
            chaId: 'char-1',
            chatPage: 0,
            chats: [{
                id: 'chat-1',
                message: [{ role: 'user', data: 'existing' }],
            }],
        }],
    },
}))

vi.mock('../storage/database.svelte', () => ({
    getDatabase: () => cmdMocks.db,
    setDatabase: vi.fn(),
    getCurrentCharacter: () => cmdMocks.db.characters[0],
    getCurrentChat: () => cmdMocks.db.characters[0].chats[0],
    setCurrentChat: vi.fn(),
}))

vi.mock('../stores.svelte', async () => {
    const { writable } = await import('svelte/store')
    return { selectedCharID: writable(0) }
})

vi.mock('../alert', () => ({
    alertInput: vi.fn(),
    alertMd: vi.fn(),
    alertNormal: vi.fn(),
    alertSelect: vi.fn(),
    notifyError: cmdMocks.notifyError,
}))

vi.mock('../process/tts', () => ({ sayTTS: vi.fn() }))
vi.mock('../parser/parser.svelte', () => ({ risuChatParser: (t: string) => t }))
vi.mock('../process/index.svelte', () => ({ sendChat: cmdMocks.sendChat }))
vi.mock('../process/generationState', () => ({ chatGenKey: (id: string) => id, endGeneration: vi.fn() }))
vi.mock('../process/lorebook.svelte', () => ({ loadLoreBookV3Prompt: vi.fn() }))
vi.mock('../process/triggers', () => ({ runTrigger: cmdMocks.runTrigger }))
vi.mock('../core/coreFlag', () => ({ isCoreRuntime: () => cmdMocks.coreRuntime }))
vi.mock('../core/coreClient', () => ({
    isServerCoreEnabled: () => cmdMocks.serverCoreEnabled,
    sendBatch: cmdMocks.sendBatch,
    sendTrigger: cmdMocks.sendTrigger,
}))
vi.mock('../platform', () => ({
    get isNodeServer() { return cmdMocks.isNodeServer },
}))

import { applyCommandDraftOutcome, processMultiCommand } from '../process/command'

describe('P4 /multisend command parsing and server dispatch', () => {
    beforeEach(() => {
        vi.clearAllMocks()
        cmdMocks.coreRuntime = false
        cmdMocks.serverCoreEnabled = true
        cmdMocks.isNodeServer = true
        cmdMocks.sendBatch.mockResolvedValue({ jobId: 'batch-1' })
    })

    test('manual triggers run on the server, wait before the next pipe and stay local inside the core', async () => {
        await processMultiCommand('/trigger first | /trigger second')
        expect(cmdMocks.sendTrigger.mock.calls).toEqual([
            ['char-1', 'chat-1', { kind: 'manual', key: 'first' }, { waitForResult: true }],
            ['char-1', 'chat-1', { kind: 'manual', key: 'second' }, { waitForResult: false }],
        ])
        expect(cmdMocks.runTrigger).not.toHaveBeenCalled()
        cmdMocks.coreRuntime = true
        await processMultiCommand('/trigger nested')
        expect(cmdMocks.runTrigger).toHaveBeenCalledOnce()
        expect(cmdMocks.sendTrigger).toHaveBeenCalledTimes(2)
    })

    test('rejected trigger stops the pipe and retains the draft', async () => {
        cmdMocks.sendTrigger.mockRejectedValueOnce(new Error('offline'))
        expect(await processMultiCommand('/trigger first | /trigger second')).toBeNull()
        expect(cmdMocks.sendTrigger).toHaveBeenCalledOnce()
        expect(cmdMocks.runTrigger).not.toHaveBeenCalled()
    })

    test('preserves unquoted ||| delimiters (including clear|||) instead of splitting as STScript single-| pipes', async () => {
        const res = await processMultiCommand('/multisend clear|||First prompt|||Second prompt')
        expect(res).toBe('')
        expect(cmdMocks.sendBatch).toHaveBeenCalledTimes(1)
        expect(cmdMocks.sendBatch).toHaveBeenCalledWith({
            kind: 'multisend',
            chaId: 'char-1',
            chatId: 'chat-1',
            clearMode: true,
            items: ['First prompt', 'Second prompt'],
        })
        expect(cmdMocks.sendChat).not.toHaveBeenCalled()
    })

    test('stages a standalone command before dispatch and retains a failed stage', async () => {
        const release = vi.fn()
        const command = '/multisend Alpha|||Beta'
        const stage = { submissionId: 'submit-1', ready: Promise.resolve(), release }
        expect(await processMultiCommand(command, () => stage)).toBe('')
        expect(cmdMocks.sendBatch).toHaveBeenCalledWith(expect.objectContaining({ submissionId: 'submit-1' }))
        expect(await processMultiCommand(command, () => ({
            ...stage, ready: Promise.reject(new Error('draft write failed')),
        }))).toBeNull()
        expect(cmdMocks.sendBatch).toHaveBeenCalledOnce()
        expect(release).toHaveBeenCalledTimes(2)
    })

    test('dispatches normal /multisend without clearMode when not prefixed with clear|||', async () => {
        const res = await processMultiCommand('/multisend Hello|||World')
        expect(res).toBe('')
        expect(cmdMocks.sendBatch).toHaveBeenCalledWith({
            kind: 'multisend',
            chaId: 'char-1',
            chatId: 'chat-1',
            clearMode: false,
            items: ['Hello', 'World'],
        })
    })

    test('preserves draft without falling through to normal send when sendBatch rejects (e.g., 409 busy)', async () => {
        const err = new Error('A job is already in progress for this chat')
        cmdMocks.sendBatch.mockRejectedValueOnce(err)
        const submitted = { chaId: 'char-1', chatId: 'chat-1', input: '/multisend One|||Two', translate: '' }
        const res = await processMultiCommand(submitted.input)
        expect(res).toBeNull()
        expect(cmdMocks.notifyError).toHaveBeenCalledWith(err)

        // Same draft is preserved and does NOT fall through to normal send
        expect(applyCommandDraftOutcome(res, submitted, submitted)).toBe('preserve')
        // Newly edited draft while sendBatch was in flight is also preserved
        expect(applyCommandDraftOutcome(res, submitted, {
            ...submitted,
            input: '/multisend One|||Two|||Three',
        })).toBe('preserve')
    })

    test('late success response clears unchanged draft only and never wipes edited input or another room', async () => {
        const submitted = { chaId: 'char-1', chatId: 'chat-1', input: '/multisend Hello|||World', translate: '' }
        const res = await processMultiCommand(submitted.input)
        expect(res).toBe('')

        // Unchanged composer in the same room clears the draft
        expect(applyCommandDraftOutcome(res, submitted, submitted)).toBe('clear')
        // Edited input in the same room is preserved
        expect(applyCommandDraftOutcome(res, submitted, { ...submitted, input: 'New draft text' })).toBe('preserve')
        // Edited translation box in the same room is preserved
        expect(applyCommandDraftOutcome(res, submitted, { ...submitted, translate: 'New translate' })).toBe('preserve')
        // Switched chat room is preserved (does not clear the new room's draft)
        expect(applyCommandDraftOutcome(res, submitted, { ...submitted, chatId: 'chat-2' })).toBe('preserve')
        // Switched character is preserved
        expect(applyCommandDraftOutcome(res, submitted, { ...submitted, chaId: 'char-2' })).toBe('preserve')
        // Non-command falls through to normal message send
        expect(applyCommandDraftOutcome(false, submitted, submitted)).toBe('fallthrough')
    })

    test('keeps local sequential loop in non-server mode', async () => {
        cmdMocks.isNodeServer = false
        cmdMocks.serverCoreEnabled = false
        cmdMocks.sendChat.mockResolvedValue(true)
        const res = await processMultiCommand('/multisend Local1|||Local2')
        expect(res).toBe('')
        expect(cmdMocks.sendBatch).not.toHaveBeenCalled()
        expect(cmdMocks.sendChat).toHaveBeenCalledTimes(2)
    })
})
