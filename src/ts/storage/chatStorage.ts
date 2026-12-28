import { forageStorage } from "../globalApi.svelte"
import { type Chat, type ChatStub, type ChatOrStub, isChatStub } from "./database.svelte"
import { tick } from "svelte"
import { writable } from "svelte/store"
import { createChatDeltaSync, indexedDbChatCopies } from "./chatDeltaSync"

// ── Stub ↔ Placeholder conversion ───────────────────────────────────────────

/**
 * Convert a ChatStub to a placeholder Chat with safe empty defaults.
 * The placeholder passes all Chat type checks so existing code works unchanged.
 * `_placeholder: true` marks it for hydration and dirty-tracking suppression.
 *
 * Key presence is preserved (mirroring chatToStub) so an explicit null from
 * the server — meaning "user cleared this field" — survives the placeholder
 * round-trip. Otherwise the next chatToStub call would emit a "remove" patch
 * op and the server merge would fall back to a stale fullChat value.
 */
export function stubToPlaceholder(stub: ChatStub): Chat {
    const placeholder: Chat = {
        message: [],
        note: '',
        name: stub.name,
        localLore: [],
        id: stub.id,
        fmIndex: -1,
        _placeholder: true,
    }
    if ('lastDate' in stub) placeholder.lastDate = stub.lastDate
    if ('folderId' in stub) placeholder.folderId = stub.folderId
    if ('modules' in stub) placeholder.modules = stub.modules
    return placeholder
}

/**
 * Convert a Chat (or placeholder) to a ChatStub for database.bin encoding.
 *
 * Key presence is preserved even when the value is null/undefined so the
 * stub round-trip distinguishes "user cleared" from "field absent". The
 * server merge layer relies on `in` semantics — see mergeChatStubWithFullChat.
 */
export function chatToStub(chat: Chat | ChatStub): ChatStub {
    if (isChatStub(chat)) return chat
    const stub: ChatStub = {
        id: chat.id ?? '',
        name: chat.name ?? '',
        _stub: true,
    }
    if ('lastDate' in chat) stub.lastDate = chat.lastDate
    if ('folderId' in chat) stub.folderId = chat.folderId
    if ('modules' in chat) stub.modules = chat.modules
    return stub
}

/**
 * A chat-content reload can reach us before the matching DB patch. Array
 * operations must use the patch's previous revision, not a module list that
 * already contains the edit. Other chats can still have unsaved local edits.
 *
 * Only metadata is exposed to the synchronous patch. The caller reattaches
 * loaded bodies by id on success. On failure restore the actual slots before
 * rebasing; comparing raw stubs with Svelte proxies via indexOf is unreliable.
 */
export function applyWithChatStubs(
    characters: { chaId: string, chats: Chat[] }[],
    baseline: { chaId: string, chats: ChatStub[] }[],
    patch: readonly { path: string }[],
    apply: () => void,
): void {
    const moduleTargets = new Set<string>()
    for (const op of patch) {
        const match = /^\/characters\/(\d+)\/chats\/(\d+)\/modules(?:\/|$)/.exec(op.path)
        if (match) moduleTargets.add(match[1] + '/' + match[2])
    }
    const originals = new Map<{ chats: Chat[] }, Chat[]>()
    try {
        for (const [ci, char] of characters.entries()) {
            if (!char?.chaId || !Array.isArray(char.chats)) continue
            const slots: ChatOrStub[] = char.chats
            for (let i = 0; i < slots.length; i++) {
                const chat = char.chats[i]
                if (!chat?.id) continue
                const resetModules = moduleTargets.size > 0 && moduleTargets.has(ci + '/' + i)
                if (chat._placeholder && !resetModules) continue
                if (!originals.has(char)) originals.set(char, char.chats.slice())
                const stub = { ...chatToStub(chat) }
                if (resetModules) {
                    const before = baseline[ci]
                    const prior = before?.chats?.[i]
                    if (before?.chaId !== char.chaId || prior?.id !== chat.id) {
                        throw new Error('Chat changed before applying module patch')
                    }
                    if ('modules' in prior) stub.modules = prior.modules
                    else delete stub.modules
                }
                if (Array.isArray(stub.modules)) stub.modules = stub.modules.slice()
                slots[i] = stub
            }
        }
        apply()
    } catch (error) {
        for (const [char, chats] of originals) char.chats = chats
        throw error
    }
}

/**
 * Replace all ChatStubs in a character's chats array with placeholder Chats.
 * Call this once after decoding database.bin so runtime code only sees Chat objects.
 *
 * Self-healing for hybrid corruption: if a chat carries the `_stub: true`
 * flag *and* a real message array (legacy v1.4.x disk corruption), strip the
 * flag and keep the Chat as-is. Converting it to a placeholder would call
 * stubToPlaceholder, which resets `message` to `[]` — the corruption would
 * become real data loss the moment the user sees the chat list.
 */
export function convertStubsToPlaceholders(chats: ChatOrStub[]): Chat[] {
    return chats.map(c => {
        if (!c) return c as Chat
        if ((c as any)._stub === true && Array.isArray((c as any).message)) {
            const { _stub: _drop, ...rest } = c as any
            return rest as Chat
        }
        return isChatStub(c) ? stubToPlaceholder(c) : (c as Chat)
    })
}

// Classify a chat slot by shape. Used by the chat-data guard's diagnostic
// dump to surface hybrid corruption (the `_stub: true` + message pattern that
// caused widespread chat data loss in v1.4.x).
export type ChatShape = 'stub' | 'placeholder' | 'hybrid' | 'full' | 'empty' | 'neither'

export function classifyChat(c: any): ChatShape {
    if (!c) return 'empty'
    const isStub = c._stub === true
    const isPh = c._placeholder === true
    const hasMessage = Array.isArray(c.message)
    if (isStub && hasMessage) return 'hybrid'
    if (isStub) return 'stub'
    if (isPh) return 'placeholder'
    if (hasMessage) return 'full'
    return 'neither'
}

// ── Hydration state ──────────────────────────────────────────────────────────

function chatKey(chaId: string, chatId: string): string {
    return `${chaId}/${chatId}`
}

/** Hydration in progress — suppress dirty tracking */
export const hydrationInFlight = new Set<string>()

/** Hydration just applied to memory — suppress until next tick */
export const hydrationJustApplied = new Set<string>()

/** Track in-flight hydration promises to avoid duplicate fetches */
const hydrationPromises = new Map<string, Promise<Chat | null>>()

/** Track in-flight server reloads (coalesced with one trailing rerun if needed) */
const reloadPromises = new Map<string, Promise<Chat | null>>()
const reloadPendingAgain = new Set<string>()

// Hooks registered by coreClient / saveDb without introducing circular imports.
let coreChatSaveBlocker: ((chatId: string) => boolean) | null = null
let clearTrackedChatHandler: ((chaId: string, chatId: string) => void) | null = null

export function setCoreChatSaveBlocker(fn: ((chatId: string) => boolean) | null): void {
    coreChatSaveBlocker = fn
}

export function isChatSaveBlockedByCore(chatId: string | undefined): boolean {
    if (!chatId || !coreChatSaveBlocker) return false
    return coreChatSaveBlocker(chatId)
}

export function registerClearTrackedChatHandler(fn: ((chaId: string, chatId: string) => void) | null): void {
    clearTrackedChatHandler = fn
}

// A change to a chat that is not saved here because the core is working on it.
let coreBlockedEditHandler: ((chaId: string, chatId: string) => void) | null = null

export function setCoreBlockedEditHandler(fn: ((chaId: string, chatId: string) => void) | null): void {
    coreBlockedEditHandler = fn
}

export function noteCoreBlockedEdit(chaId: string, chatId: string): void {
    coreBlockedEditHandler?.(chaId, chatId)
}

// A placeholder here just received its messages from the server.
let chatHydratedHandler: ((chaId: string, chatId: string) => void) | null = null

export function setChatHydratedHandler(fn: ((chaId: string, chatId: string) => void) | null): void {
    chatHydratedHandler = fn
}

// ── Server fetch/save ───────────────────────────────────────────────────────

export async function fetchChatFromServer(chaId: string, chatIndex: number, chatId: string): Promise<Chat | null> {
    if (!chaId || !chatId) return null
    const storage = forageStorage.realStorage
    const chat = await storage.fetchChatContent(chaId, chatIndex, chatId)
    if (chat?.id !== chatId || chat._placeholder || !Array.isArray(chat.message)) return null
    return chat
}

// Opening and saving go through delta sync (chatDeltaSync.ts): only what
// changed crosses the wire for long chats. Exports and backups keep using
// fetchChatFromServer above, which always transfers the whole chat.
const chatDeltaSync = createChatDeltaSync({
    fetchChatContentDelta: (chaId, chatIndex, chatId, copy) => forageStorage.realStorage.fetchChatContentDelta(chaId, chatIndex, chatId, copy),
    saveChatContentDelta: (chaId, chatIndex, chatId, chat, base) => forageStorage.realStorage.saveChatContentDelta(chaId, chatIndex, chatId, chat, base),
}, indexedDbChatCopies)

export async function saveChatToServer(chaId: string, chatIndex: number, chatId: string, chat: Chat): Promise<void> {
    await chatDeltaSync.saveChat(chaId, chatIndex, chatId, chat)
}

// ── Hydration ───────────────────────────────────────────────────────────────

/**
 * Check if a specific chat is currently being hydrated (for dirty tracking suppression).
 */
export function isHydrating(chaId: string, chatId: string): boolean {
    const key = chatKey(chaId, chatId)
    return hydrationInFlight.has(key) || hydrationJustApplied.has(key)
}

/**
 * Chats whose last hydration failed, keyed `chaId/chatId`: 'missing' when the
 * server holds no body (404), 'error' for any other failure. The chat screen
 * shows this instead of "loading" forever. A missing body is left as a
 * placeholder, never replaced by an empty chat: an empty save could overwrite
 * messages another device or a backup still holds.
 */
export type ChatLoadFailure = 'missing' | 'error'
export const chatLoadFailures = writable<ReadonlyMap<string, ChatLoadFailure>>(new Map())

function setChatLoadFailure(key: string, failure: ChatLoadFailure | null): void {
    chatLoadFailures.update(failures => {
        if ((failures.get(key) ?? null) === failure) return failures
        const next = new Map(failures)
        if (failure) next.set(key, failure)
        else next.delete(key)
        return next
    })
}

/**
 * Hydrate a placeholder Chat in-place on the character's chats array.
 * If the slot is already a real Chat (not placeholder), returns it as-is.
 * Returns the hydrated Chat, or null if fetch failed.
 */
export async function ensureChatHydrated(
    chats: Chat[],
    index: number,
    chaId: string,
): Promise<Chat | null> {
    const slot = chats[index]
    if (!slot) return null
    if (!slot._placeholder) return slot

    const chatId = slot.id
    if (!chatId) return null
    const key = chatKey(chaId, chatId)

    // Deduplicate concurrent hydration for the same chat
    const existing = hydrationPromises.get(key)
    if (existing) {
        const loaded = await existing
        // The load in flight may have filled a chat list that a resync has
        // replaced since: this one still holds the placeholder.
        const current = loaded ? chats.findIndex(chat => chat?.id === chatId) : -1
        return chats[current]?._placeholder ? ensureChatHydrated(chats, current, chaId) : loaded
    }

    const promise = (async () => {
        hydrationInFlight.add(key)
        setChatLoadFailure(key, null)
        try {
            let full: Chat | null
            try {
                full = await chatDeltaSync.fetchChat(chaId, index, chatId)
            } catch (error) {
                setChatLoadFailure(key, 'error')
                throw error
            }
            if (!full) {
                console.error(`[chatStorage] hydrate failed: chat not found on server (${key})`)
                setChatLoadFailure(key, 'missing')
                return null
            }

            // Clear stale streaming flags: if the app died mid-stream after a
            // save, the server copy can carry isStreaming=true forever.
            // (setDatabase does the same for chats present at boot.)
            full.isStreaming = false
            full.activeStreamingDisplayOptimizationMode = undefined

            // Yield one frame so loading overlay dismissal paints before heavy DOM work.
            // Race against a short timer so background tabs (where rAF pauses) never hang.
            if (typeof requestAnimationFrame === 'function') {
                await new Promise<void>(r => {
                    let done = false
                    const finish = () => {
                        if (done) return
                        done = true
                        clearTimeout(timer)
                        r()
                    }
                    const timer = setTimeout(finish, 50)
                    requestAnimationFrame(finish)
                })
            }

            // Re-resolve after the yield in case chats were inserted, deleted, or reordered.
            const applyIndex = chats.findIndex(chat => chat?.id === chatId)
            if (applyIndex === -1) {
                console.warn(`[chatStorage] hydrate skipped: chat removed during yield (${key})`)
                return null
            }
            const applySlot = chats[applyIndex]
            if (!applySlot?._placeholder) {
                return applySlot
            }

            // Apply to memory — mark JustApplied to suppress the reactive write-back
            hydrationJustApplied.add(key)
            try {
                chats[applyIndex] = full
                chatHydratedHandler?.(chaId, chatId)
                // Wait one tick so Svelte reactivity settles before allowing dirty tracking
                await tick()
            } finally {
                hydrationJustApplied.delete(key)
            }

            return full
        } finally {
            hydrationInFlight.delete(key)
            hydrationPromises.delete(key)
        }
    })()

    hydrationPromises.set(key, promise)
    return promise
}

/**
 * Reload an already-hydrated chat from the server in-place without flashing a
 * placeholder. Updates chatDeltaSync's serverFingerprints / IDB copy and clears
 * saveDb's dirty tracking for this chat so the fetched content is never written
 * back to the server. Ignored if the slot is unloaded (_placeholder).
 */
export async function reloadChatFromServer(
    chats: Chat[],
    index: number,
    chaId: string,
): Promise<Chat | null> {
    const slot = chats[index]
    if (!slot || slot._placeholder) return null
    const chatId = slot.id
    if (!chatId) return null
    const key = chatKey(chaId, chatId)

    const existing = reloadPromises.get(key)
    if (existing) {
        reloadPendingAgain.add(key)
        return existing
    }

    const promise = (async () => {
        let applied: Chat | null = null
        hydrationInFlight.add(key)
        try {
            do {
                reloadPendingAgain.delete(key)
                const curIdx = chats.findIndex(c => c?.id === chatId)
                if (curIdx === -1) return applied
                const curSlot = chats[curIdx]
                if (!curSlot || curSlot._placeholder) return applied

                const full = await chatDeltaSync.fetchChat(chaId, curIdx, chatId)
                if (!full) return null

                full.isStreaming = false
                full.activeStreamingDisplayOptimizationMode = undefined

                const applyIdx = chats.findIndex(c => c?.id === chatId)
                if (applyIdx === -1) return applied
                const applySlot = chats[applyIdx]
                if (!applySlot || applySlot._placeholder) return applied

                hydrationJustApplied.add(key)
                try {
                    chats[applyIdx] = full
                    await tick()
                } finally {
                    hydrationJustApplied.delete(key)
                }
                clearTrackedChatHandler?.(chaId, chatId)
                applied = full
            } while (reloadPendingAgain.has(key))
            return applied
        } finally {
            reloadPendingAgain.delete(key)
            hydrationInFlight.delete(key)
            reloadPromises.delete(key)
        }
    })()

    reloadPromises.set(key, promise)
    return promise
}

/**
 * Convenience: ensure the current active chat for a character is hydrated.
 */
export async function ensureCurrentChatReady(
    chats: Chat[],
    chatPage: number,
    chaId: string,
): Promise<Chat | null> {
    return ensureChatHydrated(chats, chatPage, chaId)
}
