import { requestChatData } from './request/request'
import type { OpenAIChat } from './index.svelte'
import { getDatabase, type character, type Database, type Message } from '../storage/database.svelte'
import { defaultAutoSuggestPrompt } from '../storage/defaultPrompts'
import { getUserName, replacePlaceholders } from '../util'
import { resolveActiveChat, type ActiveChat } from '../core/activeChat'

const AUTO_SUGGEST_CONTEXT_MESSAGES = 10

export function isLocalAutoSuggestModel(subModel: string | undefined): boolean {
    if (typeof subModel !== 'string') return false
    return subModel === 'textgen_webui' || subModel === 'mancer' || subModel.startsWith('local_')
}

export function shouldServerAutoSuggest(db: Pick<Database, 'useAutoSuggestions'> | null | undefined): boolean {
    return !!db?.useAutoSuggestions
}

export function buildAutoSuggestPrompt(
    db: Pick<Database, 'autoSuggestPrompt' | 'subModel'>,
    currentChar: { name: string },
    messages: readonly Message[],
): OpenAIChat[] | null {
    if (!Array.isArray(messages) || messages.length === 0) {
        return null
    }
    const lastMessages = messages.slice(Math.max(messages.length - AUTO_SUGGEST_CONTEXT_MESSAGES, 0))
    if (lastMessages.length === 0) {
        return null
    }
    const prompt = db.autoSuggestPrompt && db.autoSuggestPrompt.length > 0
        ? db.autoSuggestPrompt
        : defaultAutoSuggestPrompt

    if (isLocalAutoSuggestModel(db.subModel)) {
        return [
            {
                role: 'system',
                content: replacePlaceholders(prompt, currentChar.name),
            },
            ...lastMessages.map(({ role, data }) => ({
                role: role === 'user' ? 'user' as const : 'assistant' as const,
                content: data,
            })),
        ]
    }

    const userName = getUserName()
    return [
        {
            role: 'system',
            content: replacePlaceholders(prompt, currentChar.name),
        },
        {
            role: 'user',
            content: lastMessages
                .map((b) => (b.role === 'char' ? currentChar.name : userName) + ':' + b.data)
                .reduce((a, b) => a + ',' + b),
        },
    ]
}

export function parseAutoSuggestResult(result: string): string[] {
    if (typeof result !== 'string' || result.length === 0) {
        return []
    }
    return result
        .split('\n')
        .filter((msg) => msg.startsWith('-'))
        .map((msg) => msg.replace('-', '').trim())
        .filter((msg) => msg.length > 0)
}

export interface AutoSuggestRequestOutcome {
    ok: boolean
    suggestions?: string[]
    aborted?: boolean
    error?: string
}

export async function requestAutoSuggestions(
    db: Pick<Database, 'autoSuggestPrompt' | 'subModel'>,
    currentChar: character | { name: string; [key: string]: any },
    messages: readonly Message[],
    signal?: AbortSignal,
): Promise<AutoSuggestRequestOutcome> {
    if (signal?.aborted) {
        return { ok: false, aborted: true, error: 'Aborted' }
    }
    const promptbody = buildAutoSuggestPrompt(db, currentChar, messages)
    if (!promptbody) {
        return { ok: true, suggestions: [] }
    }
    try {
        const rq2 = await requestChatData(
            {
                formated: promptbody,
                bias: {},
                currentChar: currentChar as character,
            },
            'submodel',
            signal,
        )
        if (signal?.aborted) {
            return { ok: false, aborted: true, error: 'Aborted' }
        }
        if (rq2.type === 'fail') {
            return { ok: false, error: rq2.result || 'Auto suggest failed' }
        }
        if (rq2.type === 'streaming' || rq2.type === 'multiline') {
            return { ok: false, error: `Unsupported auto suggest response: ${rq2.type}` }
        }
        return {
            ok: true,
            suggestions: parseAutoSuggestResult(rq2.result),
        }
    } catch (err) {
        if (signal?.aborted) {
            return { ok: false, aborted: true, error: 'Aborted' }
        }
        return {
            ok: false,
            error: err instanceof Error && err.message ? err.message : String(err),
        }
    }
}

export interface ServerAutoSuggestResult {
    generated: boolean
    suggestions: string[]
    error?: string
}

export function getLastActualMessage(messages: readonly Message[] | null | undefined): Message | null {
    if (!Array.isArray(messages) || messages.length === 0) return null
    for (let i = messages.length - 1; i >= 0; i--) {
        const msg = messages[i]
        if (msg && !msg.isComment && !msg.disabled) {
            return msg
        }
    }
    return null
}

export function hasConfirmedCharSuggestTarget(
    messages: readonly Message[] | null | undefined,
    outputIds?: ReadonlySet<string> | null,
): boolean {
    const lastActual = getLastActualMessage(messages)
    if (!lastActual || lastActual.role !== 'char') {
        return false
    }
    if (outputIds !== undefined) {
        if (!outputIds || outputIds.size === 0) return false
        const lastId = typeof lastActual.chatId === 'string' ? lastActual.chatId : ''
        if (!lastId || !outputIds.has(lastId)) {
            return false
        }
    }
    return true
}

function getTailSignature(messages: readonly Message[]): {
    length: number
    tailId: string
    tailRole: string
    tailData: string
    tailDisabled: boolean
    tailIsComment: boolean
    targetId: string
    targetRole: string
    targetData: string
} {
    const length = messages.length
    const tail = length > 0 ? messages[length - 1] : null
    // A comment or disabled message can follow the answer. Snapshot its values
    // before awaiting the model, since message objects can be edited in place.
    const target = getLastActualMessage(messages)
    return {
        length,
        tailId: tail?.chatId ?? '',
        tailRole: tail?.role ?? '',
        tailData: typeof tail?.data === 'string' ? tail.data : '',
        tailDisabled: Boolean(tail?.disabled),
        tailIsComment: Boolean(tail?.isComment),
        targetId: target?.chatId ?? '',
        targetRole: target?.role ?? '',
        targetData: target?.data ?? '',
    }
}

/**
 * Generates and stores auto suggestions on the server core for a committed chat
 * state. Never bills when useAutoSuggestions is disabled (unless manual === true
 * for an explicit user reroll), and refuses to apply stale results if the chat
 * messages changed while the submodel request was in flight.
 */
export async function generateServerAutoSuggestions(
    target: ActiveChat,
    opts?: {
        signal?: AbortSignal
        manual?: boolean
        outputIds?: ReadonlySet<string>
    },
): Promise<ServerAutoSuggestResult> {
    const db = getDatabase()
    if ((!opts?.manual && !shouldServerAutoSuggest(db)) || opts?.signal?.aborted) {
        return { generated: false, suggestions: [] }
    }

    const found = resolveActiveChat(db.characters, target)
    if (!found) {
        return { generated: false, suggestions: [] }
    }
    const { char, chatIdx } = found
    const chat = char.chats[chatIdx]
    if (!chat || chat._placeholder || chat.isStreaming) {
        return { generated: false, suggestions: [] }
    }

    const messagesSnapshot = [...chat.message]
    if (messagesSnapshot.length === 0) {
        chat.suggestMessages = []
        return { generated: false, suggestions: [] }
    }
    if (!opts?.manual && !hasConfirmedCharSuggestTarget(messagesSnapshot, opts?.outputIds)) {
        return { generated: false, suggestions: [] }
    }

    const sigBefore = getTailSignature(messagesSnapshot)
    const outcome = await requestAutoSuggestions(db, char, messagesSnapshot, opts?.signal)
    if (!outcome.ok) {
        if (outcome.aborted) {
            return { generated: false, suggestions: [] }
        }
        return { generated: false, suggestions: [], error: outcome.error }
    }

    if (opts?.signal?.aborted) {
        return { generated: false, suggestions: [] }
    }

    const latestDb = getDatabase()
    if (!opts?.manual && !shouldServerAutoSuggest(latestDb)) {
        return { generated: false, suggestions: [] }
    }

    const foundAfter = resolveActiveChat(latestDb.characters, target)
    if (!foundAfter) {
        return { generated: false, suggestions: [] }
    }
    const chatAfter = foundAfter.char.chats[foundAfter.chatIdx]
    if (!chatAfter || chatAfter._placeholder || chatAfter.isStreaming) {
        return { generated: false, suggestions: [] }
    }

    const sigAfter = getTailSignature(chatAfter.message)
    if (
        sigAfter.length !== sigBefore.length ||
        sigAfter.tailId !== sigBefore.tailId ||
        sigAfter.tailRole !== sigBefore.tailRole ||
        sigAfter.tailData !== sigBefore.tailData ||
        sigAfter.tailDisabled !== sigBefore.tailDisabled ||
        sigAfter.tailIsComment !== sigBefore.tailIsComment ||
        sigAfter.targetId !== sigBefore.targetId ||
        sigAfter.targetRole !== sigBefore.targetRole ||
        sigAfter.targetData !== sigBefore.targetData ||
        (!opts?.manual && !hasConfirmedCharSuggestTarget(chatAfter.message, opts?.outputIds))
    ) {
        // Chat moved on while the submodel was responding: discard stale suggestions.
        return { generated: false, suggestions: [] }
    }

    chatAfter.suggestMessages = outcome.suggestions
    return {
        generated: true,
        suggestions: outcome.suggestions,
    }
}
