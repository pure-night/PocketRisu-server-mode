import { createSimpleCharacter } from '../stores.svelte'
import { ParseMarkdown, risuChatParser } from '../parser/parser.svelte'
import { getDatabase, type Database } from '../storage/database.svelte'
import { translateHTML } from '../translator/translator'
import { resolveActiveChat, type ActiveChat } from './activeChat'
import type { DisplayTarget } from './chatDisplay.svelte'

export interface ChatDisplayLookup {
    lookup: (target: DisplayTarget, input: string) => string | null
}

export interface ServerAutoTranslateResult {
    translated: boolean
    failedMessageIds: string[]
    error?: string
}

/**
 * Matches ChatBody.svelte's auto-translation gate:
 * - autoTranslate must be enabled and translator language non-empty
 * - translatorType must not be 'none'
 * - autoTranslateCachedOnly with LLM must NOT auto-bill uncached new outputs
 */
export function shouldServerAutoTranslate(db: Pick<Database, 'autoTranslate' | 'translator' | 'translatorType' | 'autoTranslateCachedOnly'>): boolean {
    if (!db.autoTranslate || !db.translator) return false
    if (db.translatorType === 'none') return false
    if (db.autoTranslateCachedOnly && db.translatorType === 'llm') return false
    return true
}

function formatError(err: unknown): string {
    if (err instanceof Error && err.message) return err.message
    return String(err)
}

/**
 * Auto-translates newly committed assistant outputs on the server core using
 * the exact same cache-key paths as ChatBody.svelte / Chat.svelte so phones
 * opening later or on another device reuse the persisted translation cache
 * without re-running editdisplay hooks, re-billing paid models, or overwriting
 * original message data.
 */
export async function autoTranslateCommittedOutputs(
    target: ActiveChat,
    messageIds: Iterable<string>,
    opts?: {
        signal?: AbortSignal
        display?: ChatDisplayLookup | null
        failedDisplays?: ReadonlySet<string>
    },
): Promise<ServerAutoTranslateResult> {
    const result: ServerAutoTranslateResult = {
        translated: false,
        failedMessageIds: [],
    }

    const db = getDatabase()
    if (!shouldServerAutoTranslate(db) || opts?.signal?.aborted) {
        return result
    }

    for (const messageId of messageIds) {
        if (opts?.signal?.aborted) break

        const found = resolveActiveChat(getDatabase().characters, target)
        if (!found) break
        const { char, chatIdx } = found
        const chat = char.chats[chatIdx]
        if (!chat || chat._placeholder || chat.isStreaming) continue

        const index = chat.message.findIndex((m) => m?.chatId === messageId)
        if (index < 0) continue
        const msg = chat.message[index]
        if (!msg || msg.role !== 'char' || msg.isComment || msg.disabled || typeof msg.data !== 'string' || !msg.data.trim()) {
            continue
        }

        const currentDb = getDatabase()
        if (!shouldServerAutoTranslate(currentDb)) break

        const text = msg.data
        const swipe = msg.swipeId ?? 0
        const cbsConditions = { firstmsg: false, chatRole: msg.role }
        const simpleChar = createSimpleCharacter(char)
        const displayTarget: DisplayTarget = {
            chaId: target.chaId,
            chatId: target.chatId,
            messageId,
            index,
            swipe,
            text,
        }
        // Never invoke a failed display hook again just to prepare a translation.
        const skipDisplay = opts?.failedDisplays?.has(messageId) === true
        const displayHook = {
            signal: opts?.signal,
            lookup: async (input: string) => skipDisplay ? input : opts?.display?.lookup(displayTarget, input) ?? null,
        }

        let msgError = ''
        let freshTranslation = false

        try {
            const msgDisplay = risuChatParser(text, {
                chara: char.name,
                chatID: index,
                rmVar: true,
                visualize: true,
                cbsConditions,
            })
            if (!msgDisplay || !msgDisplay.trim()) continue

            let translationInput: string
            if (currentDb.translatorType === 'llm' && currentDb.translateBeforeHTMLFormatting) {
                translationInput = msgDisplay
            } else if (!currentDb.legacyTranslation) {
                translationInput = await ParseMarkdown(msgDisplay, simpleChar, 'pretranslate', index, cbsConditions, displayHook)
            } else {
                translationInput = await ParseMarkdown(msgDisplay, simpleChar, 'notrim', index, cbsConditions, displayHook)
            }

            if (opts?.signal?.aborted) break
            if (!translationInput || !translationInput.trim()) continue

            await translateHTML(translationInput, false, simpleChar, index, false, {
                skipDisplay,
                ...(opts?.signal ? { abortSignal: opts.signal } : {}),
                onCacheState: (cached) => {
                    if (!cached) freshTranslation = true
                },
                onError: (err) => {
                    if (!msgError) msgError = err || 'Translation failed'
                },
                onPersistError: (err) => {
                    const detail = `Translation cache save failed: ${formatError(err)}`
                    if (!msgError) msgError = detail
                },
            })
        } catch (err) {
            if (opts?.signal?.aborted) break
            msgError = formatError(err)
            console.warn('[core] server auto-translation failed:', err)
        }

        if (msgError) {
            result.failedMessageIds.push(messageId)
            if (!result.error) result.error = msgError
        } else if (freshTranslation) {
            result.translated = true
        }
    }

    return result
}
