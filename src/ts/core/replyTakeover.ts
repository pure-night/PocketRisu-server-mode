import { authHeader } from '../process/request/jobFetch'
import { recoverTerminalJob, type ModelJobRecord } from '../process/request/jobRecovery'
import { runChatOutputListeners } from '../process/chatOutputListeners.svelte'
import { runInlayScreen } from '../process/inlayScreen'
import { processScriptFull } from '../process/scripts'
import { runTrigger } from '../process/triggers'
import { getDatabase, normalizeChat, type character, type Chat } from '../storage/database.svelte'
import { trimUntilPunctuation } from '../util'

const POLL_MS = 1500

type Found = { char: character; chat: Chat; chatIdx: number }

// What a reply goes through after it arrives (process/index.svelte.ts).
async function finishReply(id: string, find: () => Found | null) {
    const at = () => {
        const found = find()
        const index = found?.chat.message.findIndex((m) => m?.chatId === id) ?? -1
        return found && index >= 0 ? { ...found, index } : null
    }
    let now = at()
    if (!now) return
    let text = (await processScriptFull(now.char, now.chat.message[now.index].data.trim(), 'editoutput', now.index)).data
    if (getDatabase().removeIncompleteResponse) text = trimUntilPunctuation(text)
    const inlay = runInlayScreen(now.char, text)
    text = inlay.promise ? await inlay.promise : inlay.text
    now = at()
    if (!now) return
    now.chat.message[now.index].data = text
    now.char.reloadKeys = (now.char.reloadKeys ?? 0) + 1
    const result = await runTrigger(now.char, 'output', { chat: now.chat })
    now = at()
    if (now && result?.chat) now.char.chats[now.chatIdx] = normalizeChat(result.chat)
    now = at()
    if (now) await runChatOutputListeners(now.char, now.chat, getDatabase().characters.indexOf(now.char), now.chatIdx, now.index)
}

/**
 * The reply the previous core was receiving when Chromium died. The server
 * went on receiving it; this waits for its end and writes it into the chat the
 * way the app recovers a reply after a closed tab.
 *
 * Returns the ID of the written message.
 */
export async function takeOverReply(id: string, find: () => Found | null, signal: AbortSignal): Promise<string> {
    const chat = () => find()?.chat
    const url = `/api/model-jobs/${encodeURIComponent(id)}`
    const cancel = () => {
        void (async () => fetch(url, { method: 'DELETE', headers: await authHeader() }))().catch(() => {})
    }
    if (signal.aborted) cancel()
    signal.addEventListener('abort', cancel, { once: true })
    try {
        let job: ModelJobRecord
        while (true) {
            signal.throwIfAborted()
            const res = await fetch(url, { headers: await authHeader(), signal })
            if (!res.ok) throw new Error(`The kept reply is unavailable (HTTP ${res.status})`)
            job = await res.json()
            if (job.status !== 'running') break
            await new Promise((resolve) => setTimeout(resolve, POLL_MS))
        }
        if (job.status !== 'done') throw new Error(job.error || 'Model request failed')

        const written = () => chat()?.message.find((m) =>
            !!job.generationId && (m?.generationInfo?.generationId === job.generationId || m?.chatId === job.generationId))
        if (job.isContinue && !written()) {
            // The mark on the continued message was lost with the old core.
            const target = chat()?.message.at(-1)
            if (target) {
                target.generationInfo = {
                    ...target.generationInfo,
                    generationId: job.generationId ?? undefined,
                    continuation: { generationId: job.generationId ?? '', baseText: target.data ?? '', applied: false },
                }
            }
        }
        await recoverTerminalJob(job)
        const message = written()
        if (!message?.chatId) throw new Error('The kept reply could not be read')
        const messageId = message.chatId
        try {
            await finishReply(messageId, find)
        } catch (err) {
            // The reply itself is kept.
            console.error('[core] scripts failed on the kept reply:', err)
        }
        return messageId
    } finally {
        signal.removeEventListener('abort', cancel)
    }
}
