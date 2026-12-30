import { applyOperation, compare, type Operation } from 'fast-json-patch'
import { v4 } from 'uuid'

// Edits made on a device while the core works on the same chat.
//
// The original app edits the very message array the generation uses, so an
// edit made during generation is kept. In server mode the device copy is not
// saved while the core works, so the device sends only what the user changed
// (per message, per field) and the core applies it to the chat it holds.

export type ChatEditOp =
    | { kind: 'message'; id?: string; index: number; role?: string; data?: string; patch: Operation[] }
    | { kind: 'delete'; id?: string; index: number; role?: string; data?: string }
    | { kind: 'chat'; patch: Operation[] }
    // Added at the end of the chat, the only place this app adds messages.
    | { kind: 'insert'; message: Record<string, unknown> }

// Chat fields that are never sent: messages go per message, and list
// metadata (name, folder, modules) is saved with the database as usual.
const SKIPPED_CHAT_FIELDS = new Set([
    'message', 'id', 'isStreaming', 'activeStreamingDisplayOptimizationMode', 'streamComplete', '_placeholder', '_stub',
    'lastDate', 'name', 'folderId', 'modules', 'suggestMessages',
])

interface BaselineMessage {
    ref: object
    json: string
}

export interface ChatEditBaseline {
    chat: object
    messages: BaselineMessage[]
    fields: string
}

function chatFields(chat: Record<string, unknown>): string {
    const fields: Record<string, unknown> = {}
    for (const key of Object.keys(chat)) {
        if (!SKIPPED_CHAT_FIELDS.has(key)) fields[key] = chat[key]
    }
    return JSON.stringify(fields)
}

function messageList(chat: any): any[] {
    return Array.isArray(chat?.message) ? chat.message : []
}

export function createChatEditBaseline(chat: any, skip?: (msg: any) => boolean): ChatEditBaseline {
    const messages: BaselineMessage[] = []
    for (const msg of messageList(chat)) {
        if (!msg || typeof msg !== 'object' || skip?.(msg)) continue
        messages.push({ ref: msg, json: JSON.stringify(msg) })
    }
    return { chat, messages, fields: chatFields(chat) }
}

export interface ChatEditDiffOptions {
    // Messages removed by the device itself (reroll preview), not by the user.
    removedByApp?: { has(msg: object): boolean }
    // Messages whose text the stream writes (continue), as in the original.
    streamedText?: { has(msg: object): boolean }
    // Rows the device shows on its own (the reply preview).
    skip?: (msg: any) => boolean
}

/** The user's changes since the baseline, and the baseline once they are sent. */
export function diffChatEdits(base: ChatEditBaseline, chat: any, opts: ChatEditDiffOptions = {}) {
    const ops: ChatEditOp[] = []
    const current = messageList(chat)
    const positions = new Map<object, number>()
    for (let i = 0; i < current.length; i++) {
        if (current[i] && typeof current[i] === 'object') positions.set(current[i], i)
    }
    const messages: BaselineMessage[] = []
    for (let i = 0; i < base.messages.length; i++) {
        const entry = base.messages[i]
        const before = JSON.parse(entry.json)
        const where = { id: typeof before.chatId === 'string' && before.chatId ? before.chatId : undefined, index: i,
            role: before.role, data: before.data }
        const pos = positions.get(entry.ref)
        if (pos === undefined) {
            if (!opts.removedByApp?.has(entry.ref)) ops.push({ kind: 'delete', ...where })
            continue
        }
        const json = JSON.stringify(current[pos])
        messages.push({ ref: entry.ref, json })
        if (json === entry.json) continue
        const streamed = opts.streamedText?.has(entry.ref)
        const patch = compare(before, JSON.parse(json)).filter(op =>
            op.path !== '/chatId' && !(streamed && op.path === '/data'))
        if (patch.length) ops.push({ kind: 'message', ...where, patch })
    }
    const known = new Set(base.messages.map(entry => entry.ref))
    for (const msg of current) {
        if (!msg || typeof msg !== 'object' || known.has(msg) || opts.skip?.(msg)) continue
        // Both sides need the same ID, or sending it again would add it twice.
        msg.chatId ||= v4()
        const json = JSON.stringify(msg)
        messages.push({ ref: msg, json })
        ops.push({ kind: 'insert', message: JSON.parse(json) })
    }
    const fields = chatFields(chat)
    if (fields !== base.fields) {
        const before = JSON.parse(base.fields), after = JSON.parse(fields)
        // One op per variable: the first ones as a whole map would replace
        // those the core has set meanwhile.
        if (after.scriptstate) before.scriptstate ??= {}
        const patch = compare(before, after)
        if (patch.length) ops.push({ kind: 'chat', patch })
    }
    return { ops, next: { chat: base.chat, messages, fields } as ChatEditBaseline }
}

function findMessage(list: any[], op: { id?: string; index: number; role?: string; data?: string }): number {
    if (op.id) return list.findIndex(m => m?.chatId === op.id)
    // Old messages without an ID: the same row, or else the nearest one
    // with the same role and text.
    const same = (m: any) => !!m && m.role === op.role && m.data === op.data
    if (same(list[op.index])) return op.index
    let best = -1
    for (let i = 0; i < list.length; i++) {
        if (same(list[i]) && (best === -1 || Math.abs(i - op.index) < Math.abs(best - op.index))) best = i
    }
    return best
}

function applyEach(target: any, patch: Operation[], allowed?: (path: string) => boolean): number {
    let applied = 0
    for (const op of patch) {
        if (!op || typeof op.path !== 'string' || (allowed && !allowed(op.path))) continue
        try {
            applyOperation(target, structuredClone(op), false, true)
            applied++
        } catch {
            // The core changed that part meanwhile; the rest still applies.
        }
    }
    return applied
}

/**
 * Applies a device's edits to the chat the core holds. `extraLists` are other
 * message lists that may become the chat again (the pre-reroll copy).
 */
export function applyChatEdits(chat: any, ops: ChatEditOp[], extraLists: any[][] = []): number {
    let applied = 0
    for (const op of ops) {
        if (!op || typeof op !== 'object') continue
        if (op.kind === 'chat') {
            if (!Array.isArray(op.patch)) continue
            if (op.patch.some(p => p?.path?.startsWith?.('/scriptstate/'))) chat.scriptstate ??= {}
            applied += applyEach(chat, op.patch, path => !SKIPPED_CHAT_FIELDS.has(path.split('/')[1] ?? ''))
            continue
        }
        if (op.kind === 'insert') {
            const id = op.message?.chatId
            if (typeof id !== 'string' || !id || typeof op.message.data !== 'string' ||
                (op.message.role !== 'user' && op.message.role !== 'char')) continue
            for (const list of [messageList(chat), ...extraLists]) {
                if (!Array.isArray(list) || list.some(m => m?.chatId === id)) continue
                list.push(structuredClone(op.message))
                applied++
            }
            continue
        }
        if (op.kind !== 'message' && op.kind !== 'delete') continue
        if (!Number.isSafeInteger(op.index)) continue
        const patched = new Set<object>()
        for (const list of [messageList(chat), ...extraLists]) {
            if (!Array.isArray(list)) continue
            const idx = findMessage(list, op)
            if (idx < 0) continue
            if (op.kind === 'delete') {
                list.splice(idx, 1)
                applied++
            } else if (Array.isArray(op.patch) && !patched.has(list[idx])) {
                patched.add(list[idx])
                applied += applyEach(list[idx], op.patch.filter(p => p?.path !== '/chatId'))
            }
        }
    }
    return applied
}
