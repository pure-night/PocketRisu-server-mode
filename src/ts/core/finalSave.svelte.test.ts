import { expect, test, vi } from 'vitest'
import { saveFinalChat } from './finalSave.svelte'

test('persists a delayed edit and a replaced chat before releasing autosave', async () => {
    const db = $state({ chat: { message: [{ data: 'reply' }] } })
    const writes: string[] = []
    const release = vi.fn()
    await saveFinalChat(() => db.chat, async () => {
        writes.push(db.chat.message[0].data)
        expect(release).not.toHaveBeenCalled()
        await Promise.resolve()
        if (writes.length === 1) db.chat.message[0].data += ' image'
        if (writes.length === 2) db.chat = { message: [{ data: 'final' }] }
    }, release)
    expect(writes).toEqual(['reply', 'reply image', 'final'])
    expect(release).toHaveBeenCalledOnce()
})

test('never confirms a failed or continuously changing final save', async () => {
    const chat = $state({ counter: 0 })
    const release = vi.fn()
    await expect(saveFinalChat(() => chat, async () => { throw new Error('offline') }, release))
        .rejects.toThrow('offline')
    await expect(saveFinalChat(() => chat, async () => { chat.counter++ }, release))
        .rejects.toThrow('kept changing')
    expect(release).not.toHaveBeenCalled()
})
