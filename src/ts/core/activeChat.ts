import type { character } from '../storage/database.svelte'

export const activeChatKey = 'config/active-chat'
export type ActiveChat = { chaId: string; chatId: string }

export function resolveActiveChat(characters: character[], target: ActiveChat | null) {
    if (!target?.chaId || !target.chatId) return null
    const charIdx = characters.findIndex(c => c?.chaId === target.chaId && !c.trashTime)
    const char = characters[charIdx]
    const chatIdx = char?.chats?.findIndex(c => c?.id === target.chatId) ?? -1
    return chatIdx < 0 ? null : { charIdx, chatIdx, char }
}

// Establish the boot selection without writing it back. Serialize navigation
// writes so an older request can never finish after a newer one from this tab.
export function activeChatWriter(write: (target: ActiveChat | null) => Promise<void>, onError?: () => void) {
    let last: string | undefined
    let failed = false
    let pending = Promise.resolve()
    return (target: ActiveChat | null) => {
        const key = JSON.stringify(target)
        const initial = last === undefined
        if (key === last && !failed) return pending
        last = key
        failed = false
        if (!initial) {
            const attempt = pending.then(() => write(target)).catch(err => {
                console.error('[activeChat] failed to save selection', err)
                if (pending === attempt) {
                    failed = true
                    onError?.()
                }
            })
            pending = attempt
        }
        return pending
    }
}
