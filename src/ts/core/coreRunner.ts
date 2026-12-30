import { invalidateKeys as invalidatePluginStorageKeys, keyFromKvKey, needsCorePluginReload, refreshIndex } from '../plugins/pluginStorageStore'
import { tick } from 'svelte'
import { get } from 'svelte/store'
import { v4 } from 'uuid'
import { getDatabase, loadTogglesFromChat, normalizeChat, type character, type Chat } from '../storage/database.svelte'
import { createSimpleCharacter, DBState, ReloadChatPointer, ReloadGUIPointer, selectedCharID } from '../stores.svelte'
import {
    chatToStub,
    ensureChatHydrated,
    reloadChatFromServer,
    saveChatToServer,
    setCoreChatSaveBlocker,
    stubToPlaceholder,
} from '../storage/chatStorage'
import { applyPendingRemoteDbEvents, enqueueRemoteDbEvent, flushSaves, requestRootDbResync, requestImmediateSave, trackChatForSave } from '../globalApi.svelte'
import { saveFinalChat } from './finalSave.svelte'
import { applyChatEdits, type ChatEditOp } from './chatEdits'
import { resolveActiveChat, type ActiveChat } from './activeChat'
import { createChatDisplay } from './chatDisplay.svelte'
import { autoTranslateCommittedOutputs } from './serverAutoTranslate'
import { awaitPluginCall } from '../plugins/apiV3/factory'
import { translate, translateHTML } from '../translator/translator'
import { createCoreEmotionPublisher } from './coreEmotion'
import { generateServerAutoSuggestions, hasConfirmedCharSuggestTarget, shouldServerAutoSuggest } from '../process/autoSuggest'
import { buildPoEntryPrompt, deriveTranslatedPoFileName, parsePoFile, rebuildPoFile } from '../process/files/poFile'
import { runPostprocessorPipeline, setCoreTtsHandlers, type CoreTtsDispatchPayload } from '../process/tts'
import { getTTSPreprocessors, runHookPipeline } from '../process/ttsHooks'
import { requestChatData } from '../process/request/request'
import { registeredCustomPluginMCPs } from '../process/mcp/pluginmcp'
import { fromBase64, toBase64 } from './coreCalls'
import { previewBody, previewFormated, sendChat } from '../process/index.svelte'
import {
    chatGenKey,
    chatProcessStage,
    endGeneration,
    generationStates,
    registerAbort,
    stopGeneration,
} from '../process/generationState'
import {
    clearStatus,
    endStatus,
    isTerminalPhase,
    requestStatuses,
    requestStatusDisplayKey,
    toRequestStatusSnapshot,
    type RequestStatusSnapshot,
} from '../status/requestStatus'
import { clearPendingSend } from '../process/request/pendingSends'
import { runTrigger } from '../process/triggers'
import { runLuaInteractionTrigger } from '../process/scriptings'
import { processScript } from '../process/scripts'
import { loadPlugins, pluginV2 } from '../plugins/plugins.svelte'
import { loadPluginCodes, pluginCodeAtHand } from '../plugins/pluginCode'
import { v3ScriptHandlers } from '../plugins/apiV3/v3.svelte'
import { noteCoreJobState } from './coreJobWaiters'
import { hasPluginRequestSince, isPluginWorking, sincePluginWork } from "../plugins/apiV3/pluginWork"
import { takeOverReply } from './replyTakeover'
import { handlePluginUiMessage, resumeDeferredDisplay, setCoreCallHandler, setPluginUiContextHandler, setPluginUiCoreJobChat, setPluginUiDisplayLookup, setPluginUiDisplayRunner, setPluginUiSender } from './pluginUiCore'
import {
    getActiveCorePermissionRequests,
    invalidatePluginPermissionCache,
    needsPluginPermissionReload,
    setCorePermissionRelay,
} from '../plugins/apiV3/v3.svelte'

type SendMode = 'send' | 'reroll' | 'continue' | 'trigger' | 'suggest'
type BatchKind = 'po' | 'multisend'
type BatchStage = 'input' | 'generate' | 'postprocess' | 'save'

interface BatchProgress {
    total: number
    completed: number
    succeeded: number
    failed: number
    skipped: number
    currentIndex?: number
    currentStage?: BatchStage
}

interface BatchFailure {
    index: number
    stage: BatchStage
    error: string
}

interface BatchJobRequest {
    jobId: string
    chaId: string
    chatId: string
    batchKind: BatchKind
    clearMode?: boolean
    items?: string[]
    fileName?: string
    content?: string
}

// A chat's button (risu-trigger / risu-btn) or form (risu-form), pressed on
// the phone and run here.
interface TriggerRequest {
    kind: 'button' | 'form' | 'manual'
    key: string
    triggerId?: string
    data?: Record<string, unknown>
}

interface SendJobRequest {
    jobId: string
    chaId: string
    chatId: string
    text: string
    mode: SendMode
    pluginSend?: boolean
    continueInput?: boolean
    // The provider's reply the server kept when the previous core died.
    resumeReply?: string
    trigger?: TriggerRequest
}

interface PreviewRequest {
    requestId: string
    chaId: string
    chatId: string
    text?: string
    messagesOnly?: boolean
    translateReverse?: boolean
    bodyTranslation?: { index: number; messageId: string; regenerate: boolean; summary?: boolean }
}

type QueueEntry =
    | ({ kind: 'send' } & SendJobRequest)
    | ({ kind: 'batch' } & BatchJobRequest)
    | ({ kind: 'preview' } & PreviewRequest)

type JobState = 'started' | 'done' | 'error' | 'aborted'

// Dialogs a chat trigger's script can open (Lua alertNormal, alertError,
// alertInput, alertSelect, alertConfirm).
const RELAYED_ALERT_TYPES = new Set(['normal', 'error', 'input', 'select', 'ask', 'tos'])
const pendingCoreAlerts = new Map<string, (answer: string) => void>()

interface RunningJob {
    jobId: string
    chatId: string
    genKey: string
    abortController: AbortController
    reported: boolean
    saved?: boolean
    stopStreamPoll?: () => void
    forceRelease: () => void
    // A chat button or form: its dialogs are shown on the phone.
    trigger?: boolean
    // A script asked to redraw the chat (Lua reloadDisplay / reloadChat).
    reloadDisplay?: boolean
    // Latest batch progress/failures for replay on core WS reconnect.
    batchProgress?: BatchProgress
    batchFailures?: BatchFailure[]
    // The job holds its own copy of the chat: device edits go there.
    editable?: boolean
    // Edits were applied, so the chat is saved again when the job ends.
    edited?: boolean
    // Other message lists the chat may be restored to (pre-reroll copy).
    editLists?: () => any[][]
    // Messages the user added on a device meanwhile: never the reply.
    addedIds?: Set<string>
    // Errors raised so far (alertError), and those already shown on the phone.
    alertErrors?: Map<{ type: string; msg: string }, boolean>
    alertErrorTimer?: ReturnType<typeof setTimeout>
}

export interface CoreRunnerHandle {
    onAlert: (type: string, msg: string) => void
    relayAlert: (alert: { type: string; msg: string }) => Promise<string> | null
    stop: () => void
}

const RECONNECT_DELAY_MS = 2000
const ALERT_ERROR_DELAY_MS = 1000
const STREAM_POLL_INTERVAL_MS = 300

// The caller handles a failure of either promise itself.
function firstOf(a: Promise<void>, b: Promise<void>): Promise<void> {
    const first = Promise.race([a, b])
    first.catch(() => {})
    return first
}
const PLUGIN_CHECK_DEBOUNCE_MS = 1500
const PLUGIN_SETTLE_MS = 1000
// Work the plugins go on with after a reply: how long until its first request,
// how long between two, and how long the next job waits for it at most.
const PLUGIN_WORK_START_MS = 60_000
const PLUGIN_WORK_GAP_MS = 15_000
const PLUGIN_WORK_MAX_MS = 10 * 60_000
// Headless core has no toaster UI to dismiss completed request statuses.
// Keep terminal entries just long enough for async finalRecount() to publish
// authoritative token counts, then evict them so memory stays bounded.
const STATUS_TERMINAL_CLEANUP_MS = 1500

function errorToString(err: unknown): string {
    if (err instanceof Error) return err.message || String(err)
    return String(err)
}

function getLastCharMsg(msgs: any[]) {
    if (!msgs || msgs.length === 0) return null
    for (let i = msgs.length - 1; i >= 0; i--) {
        if (msgs[i].role === 'char' && !msgs[i].isComment && !msgs[i].disabled) return msgs[i]
    }
    return null
}

function cloneMessages<T>(msgs: T): T {
    const safeClone = (globalThis as any).safeStructuredClone
    if (typeof safeClone === 'function') {
        return safeClone(msgs)
    }
    return JSON.parse(JSON.stringify(msgs))
}

function hashStringFnv1a(str: string): string {
    let hash = 0x811c9dc5
    for (let i = 0; i < str.length; i++) {
        hash ^= str.charCodeAt(i)
        hash = Math.imul(hash, 0x01000193)
    }
    return (hash >>> 0).toString(16)
}

function computePluginFingerprint(): { fingerprint: string; count: number } {
    const db = getDatabase()
    const plugins = Array.isArray(db?.plugins) ? db.plugins : []
    const parts: string[] = []
    for (const plugin of plugins) {
        if (!plugin || !plugin.enabled) continue
        // reloadPluginsIfChanged() has loaded it, so installed code gives the
        // same fingerprint before and after the server takes it.
        const script = pluginCodeAtHand(plugin) ?? ''
        parts.push(`${JSON.stringify(plugin.name ?? '')}:${String(plugin.version ?? '')}:${script.length}:${hashStringFnv1a(script)}`)
    }
    return {
        fingerprint: parts.join('|'),
        count: parts.length,
    }
}

export function startCoreRunner(opts: { coreKey: string, corePage?: string }): CoreRunnerHandle {
    const { coreKey, corePage } = opts
    let ws: WebSocket | null = null
    let connected = false
    let sseClientCount = 0
    const hasConnectedTtsReceivers = () => connected && sseClientCount > 0
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null
    let disposed = false

    const queue: QueueEntry[] = []
    const savedInputs = new Set<string>()
    const finished = new Map<string, Record<string, unknown>>()
    let running: RunningJob | null = null
    let draining = false
    let lastReply: { startedAt: number; endedAt: number } | null = null
    let activeChat: ActiveChat | null | undefined
    let otherRoomToggles = false
    let idleChat: ActiveChat | null = null
    let display: ReturnType<typeof createChatDisplay> | undefined
    let pendingDisplay: { chatId: string; outputs: Set<string>; done: Promise<void> } | null = null
    let selectionPending = false
    let capturedAlertError: string | null = null
    let previewingChatId: string | null = null
    let activePreview: { requestId: string; controller: AbortController } | null = null
    let capturedPreviewAlertError: string | null = null
    const reloadingChats = new Map<string, Promise<void>>()
    let loadedPluginFingerprint: string | null = computePluginFingerprint().fingerprint
    let pluginStartupPending = true
    let pluginHooksReadyAfter = 0
    let pluginCheckTimer: ReturnType<typeof setTimeout> | null = null
    let pluginCheckDeferred = false
    let pluginReloadPromise: Promise<void> | null = null
    // Set when another device changed a plugin-storage value since the
    // plugins were last loaded.
    let pluginStorageChanged = false
    let storageInvalidation = Promise.resolve()

    setCoreChatSaveBlocker((chatId) =>
        (running?.chatId === chatId && !running.saved) ||
        previewingChatId === chatId ||
        reloadingChats.has(chatId)
    )

    // Resolves true when plugins were reloaded.
    async function reloadPluginsIfChanged(): Promise<boolean> {
        await loadPluginCodes(getDatabase()?.plugins ?? [])
        const { fingerprint, count } = computePluginFingerprint()
        const permissionsChanged = await needsPluginPermissionReload()
        await storageInvalidation
        const storageChanged = pluginStorageChanged
        if (fingerprint === loadedPluginFingerprint && !permissionsChanged && !storageChanged) return false
        // Cleared before loading: a change that arrives during the reload
        // may have been read too late, so it triggers another one.
        pluginStorageChanged = false
        try {
            if (permissionsChanged) invalidatePluginPermissionCache()
            if (storageChanged) await refreshIndex()
            await loadPlugins()
            display?.invalidate()
            loadedPluginFingerprint = fingerprint
            pluginStartupPending = true
            return true
        } catch (err) {
            // Startup clears the previous runtime's permission history. Force
            // a retry even when permissions were the only reason to reload.
            loadedPluginFingerprint = null
            if (storageChanged) pluginStorageChanged = true
            console.error('[core] plugin reload failed:', err)
            throw err
        }
    }

    async function syncPluginsIfChanged(signal: AbortSignal): Promise<void> {
        if (pluginReloadPromise) {
            await pluginReloadPromise
        }
        const task = (async () => {
            // A v3 plugin registers its hooks from its own async start-up, after
            // loadPlugins() returns; give it a moment before this job runs them.
            if (await reloadPluginsIfChanged()) {
                await new Promise((resolve) => setTimeout(resolve, PLUGIN_SETTLE_MS))
            }
        })()
        pluginReloadPromise = task
        try {
            await task
        } finally {
            if (pluginReloadPromise === task) {
                pluginReloadPromise = null
            }
        }
        // A plugin can ask for several permissions in sequence before it
        // registers its hooks. Wait only at startup, never inside a hook.
        if (!pluginStartupPending) return
        while (!disposed && !signal.aborted) {
            // The last dialog may have closed just before the job arrived.
            const settling = Date.now() < pluginHooksReadyAfter
            if (!settling && !getActiveCorePermissionRequests().length) break
            await new Promise(resolve => setTimeout(resolve, 100))
        }
        if (!disposed && !signal.aborted) pluginStartupPending = false
    }

    async function runScheduledPluginCheck(): Promise<void> {
        if (disposed) return
        if (running !== null || previewingChatId !== null || draining || pluginReloadPromise !== null) {
            pluginCheckDeferred = true
            return
        }
        const task = (async () => {
            try {
                await applyPendingRemoteDbEvents()
            } catch (err) {
                console.error('[core] failed to apply pending remote DB events for plugin check:', err)
                return
            }
            if (disposed) return
            try {
                if (await reloadPluginsIfChanged()) {
                    await new Promise((resolve) => setTimeout(resolve, PLUGIN_SETTLE_MS))
                }
            } catch {
                // Already reported by reloadPluginsIfChanged. A queued job
                // retries the change and must not start on a partial reload.
            }
        })()
        pluginReloadPromise = task
        try {
            await task
        } finally {
            if (pluginReloadPromise === task) {
                pluginReloadPromise = null
            }
            if (!disposed && pluginCheckDeferred && !draining && running === null && previewingChatId === null) {
                pluginCheckDeferred = false
                void runScheduledPluginCheck()
            }
        }
    }

    function schedulePluginCheck(immediate = false) {
        if (disposed) return
        if (pluginCheckTimer !== null) {
            clearTimeout(pluginCheckTimer)
            pluginCheckTimer = null
        }
        if (immediate) {
            void runScheduledPluginCheck()
            return
        }
        pluginCheckTimer = setTimeout(() => {
            pluginCheckTimer = null
            void runScheduledPluginCheck()
        }, PLUGIN_CHECK_DEBOUNCE_MS)
    }

    function sendEvent(payload: Record<string, unknown>) {
        if (!ws || ws.readyState !== WebSocket.OPEN) return
        try {
            ws.send(JSON.stringify(payload))
        } catch (err) {
            console.error('[core] ws send failed:', err)
        }
    }

    setPluginUiSender((msg) => sendEvent(msg))
    setPluginUiContextHandler(async ctx => {
        const target = resolveActiveChat(getDatabase().characters, ctx)
        if (!target || !await ensureChatHydrated(target.char.chats, target.chatIdx, ctx.chaId)) {
            throw new Error('Plugin UI chat is unavailable')
        }
    })
    setPluginUiCoreJobChat(() => running?.chatId ?? previewingChatId)
    // Display handlers of V3 plugins, for messages the phone is rendering.
    setPluginUiDisplayRunner(async (data) => {
        for (const handler of Array.from(pluginV2.editdisplay)) {
            if (!v3ScriptHandlers.has(handler)) continue
            const res = await handler(data)
            if (res !== null && res !== undefined) data = res
        }
        return data
    })

    // Requests of the page, made here because the plugins are here.
    setCoreCallHandler('model', async ({ arg, model }, { signal, viewer }) => {
        await applyPendingRemoteDbEvents().catch(() => {})
        const target = resolveActiveChat(getDatabase().characters, viewer)
        if (target) await ensureChatHydrated(target.char.chats, target.chatIdx, target.char.chaId)
        const char = target?.char ?? null
        const chat = target?.char.chats[target.chatIdx] ?? null
        return requestChatData({ ...arg, viewer: { char, chat } }, model, signal)
    })
    setCoreCallHandler('tts-before', (ctx) => runHookPipeline(getTTSPreprocessors(), ctx))
    setCoreCallHandler('tts-after', async (ctx) => {
        const audio = fromBase64(ctx.audio)
        const res = await runPostprocessorPipeline(audio, ctx.mimeType, ctx)
        return { audio: res.audio === audio ? null : toBase64(res.audio), mimeType: res.mimeType, skip: res.skip }
    })

    const pluginMcp = (url: string) => {
        const client = registeredCustomPluginMCPs.get(url)
        if (!client) throw new Error(`No plugin tools at ${url}`)
        return client
    }
    setCoreCallHandler('mcp-info', ({ url }) => pluginMcp(url).checkHandshake())
    setCoreCallHandler('mcp-tools', ({ url }) => pluginMcp(url).getToolList())
    setCoreCallHandler('mcp-call', ({ url, name, args }) => pluginMcp(url).callTool(name, args))

    setCorePermissionRelay((msg) => {
        if (msg.type === 'permission-resolved' && pluginStartupPending) {
            pluginHooksReadyAfter = Date.now() + PLUGIN_SETTLE_MS
        }
        sendEvent(msg)
    })

    const emotionPublisher = createCoreEmotionPublisher({
        send: (payload) => sendEvent(payload),
    })

    async function dispatchCoreTts(
        chaId: string,
        chatId: string,
        payload: CoreTtsDispatchPayload,
        signal: AbortSignal,
    ): Promise<string | undefined> {
        if (signal.aborted || disposed || !hasConnectedTtsReceivers()) return undefined
        const id = v4()
        // Replies are not read by themselves now, so a script asked for this.
        const asked = getDatabase().ttsAutoSpeech ? {} : { asked: true }
        if (payload.kind === 'device') {
            sendEvent({
                type: 'tts',
                id,
                ...asked,
                kind: 'device',
                chaId,
                chatId,
                ttsMode: payload.ttsMode,
                text: payload.text,
                ...(payload.voice ? { voice: payload.voice } : {}),
            })
            return undefined
        }
        try {
            const res = await fetch('/api/core/tts-audio', {
                method: 'POST',
                headers: {
                    'x-core-key': coreKey,
                    'x-tts-mime': payload.mimeType || 'audio/mpeg',
                    'x-tts-cha-id': chaId,
                    'x-tts-chat-id': chatId,
                    'content-type': 'application/octet-stream',
                },
                body: payload.audio,
                signal,
            })
            if (!res.ok) {
                return `TTS audio relay failed (HTTP ${res.status})`
            }
            const data = await res.json() as { ok?: boolean; skipped?: boolean; clipId?: string }
            if (data.skipped || !data.clipId || signal.aborted) {
                return undefined
            }
            sendEvent({
                type: 'tts',
                id,
                ...asked,
                kind: 'audio',
                chaId,
                chatId,
                ttsMode: payload.ttsMode,
                clipId: data.clipId,
                ...(payload.volume !== undefined ? { volume: payload.volume } : {}),
            })
            return undefined
        } catch (err) {
            if (signal.aborted) return undefined
            return `TTS audio relay failed: ${errorToString(err)}`
        }
    }

    const relayedStatuses = new Map<string, { key: string; terminal: boolean }>()
    const statusCleanupTimers = new Map<string, ReturnType<typeof setTimeout>>()
    const coreCleanedStatusIds = new Set<string>()

    function cancelCoreStatusCleanup(id: string) {
        const timer = statusCleanupTimers.get(id)
        if (timer !== undefined) {
            clearTimeout(timer)
            statusCleanupTimers.delete(id)
        }
    }

    function scheduleCoreStatusCleanup(id: string) {
        cancelCoreStatusCleanup(id)
        const timer = setTimeout(() => {
            statusCleanupTimers.delete(id)
            if (disposed) return
            const cur = get(requestStatuses).get(id)
            if (cur && isTerminalPhase(cur.phase)) {
                coreCleanedStatusIds.add(id)
                clearStatus(id)
            }
        }, STATUS_TERMINAL_CLEANUP_MS)
        statusCleanupTimers.set(id, timer)
    }

    function emitRequestStatus(entry: RequestStatusSnapshot) {
        sendEvent({ type: 'request-status', entry, serverNow: Date.now() })
    }

    function emitRequestStatusRemoved(id: string) {
        sendEvent({ type: 'request-status', removed: id, serverNow: Date.now() })
    }

    function replayActiveRequestStatuses() {
        for (const entry of get(requestStatuses).values()) {
            if (isTerminalPhase(entry.phase)) continue
            const snap = toRequestStatusSnapshot(entry)
            relayedStatuses.set(snap.id, { key: requestStatusDisplayKey(snap), terminal: false })
            emitRequestStatus(snap)
        }
    }

    function closeOrphanedChatStatuses(chatId: string, outcome: 'aborted' | 'failed') {
        const now = Date.now()
        for (const entry of get(requestStatuses).values()) {
            if (entry.chatId === chatId && !isTerminalPhase(entry.phase)) {
                endStatus(entry.id, outcome, { now })
            }
        }
    }

    const unsubRequestStatuses = requestStatuses.subscribe((map) => {
        if (disposed) return
        for (const [id, entry] of map) {
            const snap = toRequestStatusSnapshot(entry)
            const key = requestStatusDisplayKey(snap)
            const terminal = isTerminalPhase(snap.phase)
            const prev = relayedStatuses.get(id)
            if (!terminal) {
                cancelCoreStatusCleanup(id)
                coreCleanedStatusIds.delete(id)
            } else if (!statusCleanupTimers.has(id)) {
                scheduleCoreStatusCleanup(id)
            }
            if (!prev || prev.key !== key) {
                relayedStatuses.set(id, { key, terminal })
                if (connected) emitRequestStatus(snap)
            }
        }
        for (const [id, prev] of [...relayedStatuses]) {
            if (map.has(id)) continue
            relayedStatuses.delete(id)
            cancelCoreStatusCleanup(id)
            const autoCleaned = coreCleanedStatusIds.delete(id)
            if (!autoCleaned && !prev.terminal && connected) {
                emitRequestStatusRemoved(id)
            }
        }
    })

    // Scripts redraw through these stores; the phone redraws at job end.
    const markReload = () => {
        if (running) running.reloadDisplay = true
        if (!previewingChatId && (running || !draining)) display?.invalidate()
    }
    const unsubReloadStores = [ReloadGUIPointer, ReloadChatPointer].map((store) => {
        let first = true
        return store.subscribe(() => {
            if (first) first = false
            else markReload()
        })
    })

    interface JobCompletionMeta {
        generated?: true
        elapsedMs?: number
        character?: string
        translated?: true
        translationError?: string
        failedTranslationMessageIds?: string[]
        displayError?: string
        emotionError?: string
        ttsError?: string
        suggestError?: string
    }

    function reportJob(
        jobId: string,
        state: JobState,
        error?: string,
        reloadDisplay?: boolean,
        completion?: JobCompletionMeta,
    ) {
        noteCoreJobState(jobId, state)
        const msg: Record<string, unknown> = { type: 'job', jobId, state }
        if (error) msg.error = error
        if (reloadDisplay) msg.reloadDisplay = true
        if (state === 'done' && completion) {
            if (completion.generated) {
                msg.generated = true
                msg.elapsedMs = Math.max(0, Math.round(completion.elapsedMs ?? 0))
                msg.character = completion.character ?? ''
            }
            if (completion.translated) msg.translated = true
            if (completion.translationError) msg.translationError = completion.translationError
            if (completion.failedTranslationMessageIds && completion.failedTranslationMessageIds.length > 0) {
                msg.failedTranslationMessageIds = completion.failedTranslationMessageIds
            }
            if (completion.displayError) msg.displayError = completion.displayError
            if (completion.emotionError) msg.emotionError = completion.emotionError
            if (completion.ttsError) msg.ttsError = completion.ttsError
            if (completion.suggestError) msg.suggestError = completion.suggestError
        }
        if (state !== 'started') {
            finished.set(jobId, msg)
            if (finished.size > 50) {
                const oldest = finished.keys().next().value!
                finished.delete(oldest)
                savedInputs.delete(oldest)
            }
        }
        sendEvent(msg)
    }

    function reportBatchProgress(jobId: string, progress: BatchProgress, failures: BatchFailure[]) {
        const snapshotProgress: BatchProgress = { ...progress }
        const snapshotFailures: BatchFailure[] = failures.slice(0, 25).map((f) => ({ ...f }))
        if (running?.jobId === jobId) {
            running.batchProgress = snapshotProgress
            running.batchFailures = snapshotFailures
        }
        sendEvent({
            type: 'batch-progress',
            jobId,
            progress: snapshotProgress,
            failures: snapshotFailures,
        })
    }

    function reportBatchFinished(
        jobId: string,
        state: Exclude<JobState, 'started'>,
        progress: BatchProgress,
        failures: BatchFailure[],
        error?: string,
        reloadDisplay?: boolean,
    ) {
        noteCoreJobState(jobId, state)
        const cleanProgress: BatchProgress = {
            total: progress.total,
            completed: progress.completed,
            succeeded: progress.succeeded,
            failed: progress.failed,
            skipped: progress.skipped,
        }
        const cleanFailures: BatchFailure[] = failures.slice(0, 25).map((f) => ({ ...f }))
        const msg: Record<string, unknown> = {
            type: 'job',
            jobId,
            state,
            progress: cleanProgress,
            failures: cleanFailures,
        }
        if (error) msg.error = error
        if (reloadDisplay) msg.reloadDisplay = true
        finished.set(jobId, msg)
        if (finished.size > 50) {
            const oldest = finished.keys().next().value!
            finished.delete(oldest)
            savedInputs.delete(oldest)
        }
        sendEvent(msg)
    }

    async function uploadPoArtifact(
        jobId: string,
        fileName: string,
        poText: string,
        translatedCount: number,
        totalCount: number,
        partial: boolean,
    ): Promise<string | undefined> {
        try {
            const bytes = new TextEncoder().encode(poText)
            const res = await fetch('/api/core/batch-artifact', {
                method: 'POST',
                headers: {
                    'x-core-key': coreKey,
                    'x-batch-job-id': jobId,
                    'x-batch-file-name': encodeURIComponent(fileName),
                    'x-batch-translated-count': String(translatedCount),
                    'x-batch-total-count': String(totalCount),
                    'x-batch-partial': partial ? '1' : '0',
                    'content-type': 'text/x-gettext-translation; charset=utf-8',
                },
                body: bytes,
            })
            if (!res.ok) {
                return `Failed to save .po result file (HTTP ${res.status})`
            }
            return undefined
        } catch (err) {
            return `Failed to save .po result file: ${errorToString(err)}`
        }
    }

    // Use the live Svelte slot, not the plain snapshot returned by hydration.
    // Manual Continue, Send and prompt preview share the empty-input rule.
    function appendEmptyInput(chat: Chat): string | undefined {
        if (!DBState.db.useSayNothing || chat.message.at(-1)?.role === 'user') return
        const chatId = v4()
        chat.message.push({ role: 'user', data: '*says nothing*', name: null, chatId })
        return chatId
    }

    // V3 sendChat and batch entries are already prepared by their caller.
    // Only composer input runs Lua input triggers and editinput handlers.
    function appendPreparedMessage(chat: Chat, text: string) {
        chat.message.push({ role: 'user', data: text, time: Date.now(), name: null, chatId: v4() })
    }

    async function appendUserMessage(
        charIdx: number,
        chatIdx: number,
        text: string,
        signal: AbortSignal,
    ): Promise<void> {
        const char = DBState.db.characters[charIdx]
        const activeChat = char.chats[chatIdx]
        let cha = activeChat.message

        if (text === '') {
            appendEmptyInput(activeChat)
            return
        }
        if (char.type === 'character') {
            const triggerResult = await runTrigger(char, 'input', { chat: activeChat })
            signal.throwIfAborted()
            if (triggerResult) {
                cha = triggerResult.chat.message
            }
            const data = await processScript(char, text, 'editinput', {}, signal)
            signal.throwIfAborted()
            const target = DBState.db.characters[charIdx]
            if (target?.chaId !== char.chaId || target.chats[chatIdx]?.id !== activeChat.id) {
                throw new Error('Chat changed during input processing')
            }
            cha.push({
                role: 'user',
                data,
                time: Date.now(),
                name: null,
                chatId: v4(),
            })
        } else {
            cha.push({
                role: 'user',
                data: text,
                time: Date.now(),
                name: null,
                chatId: v4(),
            })
        }

        DBState.db.characters[charIdx].chats[chatIdx].message = cha
    }

    async function saveTargetChat(chaId: string, chatId: string): Promise<void> {
        const db = getDatabase()
        const char = db.characters.find((c) => c?.chaId === chaId)
        if (!char) throw new Error(`Character disappeared before save: ${chaId}`)
        const chatIdx = char.chats.findIndex((c) => c?.id === chatId)
        if (chatIdx === -1) throw new Error(`Chat disappeared before save: ${chatId}`)
        const chat = char.chats[chatIdx]
        if (!chat || chat._placeholder) {
            throw new Error(`Chat is placeholder before save: ${chaId}/${chatId}`)
        }
        try {
            await saveChatToServer(chaId, chatIdx, chatId, chat)
        } catch (err) {
            throw err
        }
    }

    // A device edited a chat the core is working on (or had just worked on).
    async function applyClientChatEdit(chaId: string, chatId: string, ops: ChatEditOp[]): Promise<void> {
        // The job is still loading its own copy of the chat.
        while (running?.chatId === chatId && !running.editable && !disposed) {
            await new Promise((r) => setTimeout(r, 50))
        }
        const job = running?.chatId === chatId ? running : null
        if (job) {
            const found = findHydratedChat(chaId, chatId)
            if (!found) throw new Error(`Chat is unavailable: ${chatId}`)
            job.addedIds ??= new Set()
            for (const op of ops) {
                if (op?.kind === 'insert' && typeof op.message?.chatId === 'string') job.addedIds.add(op.message.chatId)
            }
            const applied = applyChatEdits(found.chat, ops, job.editLists?.() ?? [])
            job.edited = true
            return
        }
        // No job on it: change the saved chat. A job queued for it waits for
        // this and then reads the chat again, as after another device's save.
        const previous = reloadingChats.get(chatId)
        const work = (async () => {
            await previous
            const char = getDatabase().characters.find((c) => c?.chaId === chaId)
            const chatIdx = char ? char.chats.findIndex((c) => c?.id === chatId) : -1
            if (!char || chatIdx === -1) throw new Error(`Chat not found: ${chatId}`)
            const slot = char.chats[chatIdx]
            if (slot && !slot._placeholder) await reloadChatFromServer(char.chats, chatIdx, chaId)
            else await ensureChatHydrated(char.chats, chatIdx, chaId)
            // Edit the copy in the database, not the object the loader returned.
            const chat = findHydratedChat(chaId, chatId)?.chat
            if (!chat) throw new Error(`Chat is unavailable: ${chatId}`)
            const applied = applyChatEdits(chat, ops)
            if (applied) await saveTargetChat(chaId, chatId)
        })()
        const tracked = work.then(() => {}, () => {})
        reloadingChats.set(chatId, tracked)
        try {
            await work
        } finally {
            if (reloadingChats.get(chatId) === tracked) reloadingChats.delete(chatId)
        }
    }

    function findHydratedChat(chaId: string, chatId: string) {
        const db = getDatabase()
        const char = db.characters.find((c) => c?.chaId === chaId)
        if (!char) return null
        const chatIdx = char.chats.findIndex((c) => c?.id === chatId)
        if (chatIdx === -1) return null
        const chat = char.chats[chatIdx]
        if (!chat || chat._placeholder) return null
        return { char, chat, chatIdx }
    }

    async function runChatTrigger(char: character, chat: Chat, trigger: TriggerRequest): Promise<void> {
        const result =
            trigger.kind === 'manual' ?
                await runTrigger(char, 'manual', { chat, manualName: trigger.key, triggerId: trigger.triggerId }) :
            trigger.kind === 'button' ?
                await runLuaInteractionTrigger('button', char, trigger.key, undefined, chat) :
                await runLuaInteractionTrigger('form', char, trigger.key, { data: trigger.data ?? {} }, chat)
        if (!result?.chat) return
        const found = findHydratedChat(char.chaId, chat.id)
        if (found) found.char.chats[found.chatIdx] = normalizeChat(result.chat)
    }

    function showErrorOnPhone(msg: string) {
        sendEvent({ type: 'core-alert', alertId: v4(), alert: { type: 'error', msg }, wait: false })
    }

    /** Shows the job's errors on the phone, except those it reports another way. */
    function showAlertErrors(job: RunningJob, reported: (string | undefined)[] = []) {
        for (const [alert, shown] of job.alertErrors ?? []) {
            if (shown || reported.includes(alert.msg)) continue
            job.alertErrors!.set(alert, true)
            sendEvent({ type: 'core-alert', alertId: v4(), alert, wait: false })
        }
    }

    function alertErrorShown(job: RunningJob, msg: string): boolean {
        for (const [alert, shown] of job.alertErrors ?? []) if (shown && alert.msg === msg) return true
        return false
    }

    async function executeSendJob(req: SendJobRequest): Promise<void> {
        const { jobId, chaId, chatId, text, mode } = req
        const genKey = chatGenKey(chatId)
        const startedAt = Date.now()
        const abortController = new AbortController()
        let resolveForceRelease!: () => void
        const forceReleasePromise = new Promise<'force-released'>((resolve) => {
            resolveForceRelease = () => resolve('force-released')
        })
        const current: RunningJob = {
            jobId,
            chatId,
            genKey,
            abortController,
            reported: false,
            forceRelease: resolveForceRelease,
            trigger: mode === 'trigger',
        }
        running = current
        capturedAlertError = null
        reportJob(jobId, 'started')

        const finalize = (state: JobState, error?: string, completion?: JobCompletionMeta) => {
            if (current.reported) return
            current.reported = true
            if (state === 'aborted' || state === 'error') {
                closeOrphanedChatStatuses(chatId, state === 'aborted' ? 'aborted' : 'failed')
            }
            if (completion?.generated) lastReply = { startedAt, endedAt: Date.now() }
            clearTimeout(current.alertErrorTimer)
            showAlertErrors(current, [error, completion?.emotionError])
            reportJob(jobId, state, error, current.reloadDisplay, completion)
        }

        let hydrated = false
        let savingFinal = false
        const persistResult = async (afterFirstSave?: () => Promise<void>) => {
            savingFinal = true
            await saveFinalChat(
                () => findHydratedChat(chaId, chatId)?.chat,
                async () => {
                    await saveTargetChat(chaId, chatId)
                    const render = afterFirstSave
                    afterFirstSave = undefined
                    await render?.()
                },
                () => { current.saved = true },
            )
        }
        let rerollState: {
            originalMessages: any[]
            originalSuggestMessages?: string[]
            savedSwipes: any[]
            trailingComments: any[]
        } | null = null
        current.editLists = () => rerollState ? [rerollState.originalMessages] : []
        const restoreRerollOriginal = () => {
            if (!rerollState) return
            const found = findHydratedChat(chaId, chatId)
            if (found) {
                found.chat.message = rerollState.originalMessages
                found.chat.suggestMessages = rerollState.originalSuggestMessages
            }
        }
        try {
            await applyPendingRemoteDbEvents()
            await syncPluginsIfChanged(abortController.signal)
            const inflightReload = reloadingChats.get(chatId)
            if (inflightReload) {
                await inflightReload
            }
            if (abortController.signal.aborted) {
                finalize('aborted')
                return
            }
            const db = getDatabase()
            const charIdx = db.characters.findIndex((c) => c?.chaId === chaId)
            if (charIdx === -1) {
                throw new Error(`Character not found: ${chaId}`)
            }
            const char = db.characters[charIdx]
            const chatIdx = char.chats.findIndex((c) => c?.id === chatId)
            if (chatIdx === -1) {
                throw new Error(`Chat not found: ${chatId}`)
            }

            if (get(generationStates).has(genKey)) {
                throw new Error(`Chat is already generating: ${chatId}`)
            }

            // Select target character/chat in memory only
            char.chatPage = chatIdx
            selectedCharID.set(charIdx)

            // Discard in-memory copy so edits made by clients since the last job are fetched fresh
            const existingSlot = char.chats[chatIdx]
            if (existingSlot && !existingSlot._placeholder) {
                char.chats[chatIdx] = stubToPlaceholder(chatToStub(existingSlot))
            }
            const activeChat = await ensureChatHydrated(char.chats, chatIdx, char.chaId)
            if (!activeChat || activeChat._placeholder) {
                throw new Error(`Failed to hydrate chat: ${chaId}/${chatId}`)
            }
            hydrated = true
            current.editable = true
            loadRoomToggles(activeChat)

            if (abortController.signal.aborted) {
                finalize('aborted')
                return
            }

            if (mode === 'trigger' && req.trigger) {
                // "/speak" in a button or manual trigger is heard on the phone.
                const clearTriggerTts = setCoreTtsHandlers(
                    async (payload) => {
                        const relayErr = await dispatchCoreTts(chaId, chatId, payload, abortController.signal)
                        if (relayErr) showErrorOnPhone(relayErr)
                    },
                    showErrorOnPhone,
                    hasConnectedTtsReceivers,
                )
                try {
                    await runChatTrigger(char, activeChat, req.trigger)
                } finally {
                    clearTriggerTts()
                }
                await persistResult()
                finalize('done')
                return
            }

            if (mode === 'suggest') {
                const suggestOutcome = await generateServerAutoSuggestions(
                    { chaId, chatId },
                    { signal: abortController.signal, manual: true },
                )
                if (abortController.signal.aborted) {
                    finalize('aborted')
                    return
                }
                if (suggestOutcome.error) {
                    finalize('error', suggestOutcome.error)
                    return
                }
                await persistResult()
                finalize('done')
                return
            }

            let continueInputId: string | undefined
            if (mode === 'send' && req.resumeReply) {
                // The message was saved before the reply was asked for.
                savedInputs.add(jobId)
                sendEvent({ type: 'input-saved', jobId })
            } else if (mode === 'send') {
                try {
                    if (req.pluginSend) {
                        // V3 sendChat('') starts generation without a new row.
                        if (text) appendPreparedMessage(DBState.db.characters[charIdx].chats[chatIdx], text)
                    } else {
                        await appendUserMessage(charIdx, chatIdx, text, abortController.signal)
                    }
                } catch (err) {
                    if (!abortController.signal.aborted || err !== abortController.signal.reason) throw err
                    finalize('aborted')
                    return
                }
                DBState.db.characters[charIdx].chats[chatIdx].suggestMessages = []
                await saveTargetChat(chaId, chatId)
                savedInputs.add(jobId)
                sendEvent({ type: 'input-saved', jobId })

                if (abortController.signal.aborted) {
                    finalize('aborted')
                    return
                }
            } else if (mode === 'reroll') {
                const lastMsg = getLastCharMsg(activeChat.message)
                if (!lastMsg) {
                    throw new Error('No character message to reroll')
                }
                const savedSwipes = lastMsg.swipes ? [...lastMsg.swipes] : [lastMsg.data]
                const originalSuggestMessages = Array.isArray(activeChat.suggestMessages)
                    ? [...activeChat.suggestMessages]
                    : undefined
                for (const message of activeChat.message) {
                    message.chatId ??= v4()
                }
                const cha = cloneMessages(activeChat.message)
                const originalMessages = cloneMessages(cha)
                if (cha.length === 0) {
                    throw new Error('No character message to reroll')
                }
                const trailingComments: any[] = []
                while (cha.length > 0 && (cha[cha.length - 1].isComment || cha[cha.length - 1].disabled)) {
                    trailingComments.unshift(cha.pop())
                }
                if (cha.length === 0) {
                    throw new Error('No character message to reroll')
                }
                const saying = cha[cha.length - 1].saying
                let sayingQu = 2
                while (cha.length > 0 && cha[cha.length - 1].role !== 'user') {
                    if (cha[cha.length - 1].saying === saying) {
                        sayingQu -= 1
                        if (sayingQu === 0) break
                    }
                    const msg = cha.pop()
                    if (!msg) break
                }
                rerollState = { originalMessages, originalSuggestMessages, savedSwipes, trailingComments }
                DBState.db.characters[charIdx].chats[chatIdx].message = cha
                DBState.db.characters[charIdx].chats[chatIdx].suggestMessages = []
            } else if (mode === 'continue') {
                continueInputId = appendEmptyInput(DBState.db.characters[charIdx].chats[chatIdx])
            }

            const continuesInput = mode === 'send' && req.continueInput === true
            const currentMsgs = DBState.db.characters[charIdx].chats[chatIdx].message
            const msgCountBeforeSend = currentMsgs.length
            const prevLast = currentMsgs[msgCountBeforeSend - 1]
            const prevLastChatId = prevLast?.chatId ?? ''
            const prevLastData = typeof prevLast?.data === 'string' ? prevLast.data : ''
            let lastStreamedText: string | null = null
            let lastComplete = false
            let streamTimer: ReturnType<typeof setInterval> | null = setInterval(() => {
                const found = findHydratedChat(chaId, chatId)
                if (!found) return
                const msgs = found.chat.message
                if (!Array.isArray(msgs) || msgs.length === 0) return
                let at = msgs.length - 1
                while (at >= 0 && current.addedIds?.has(msgs[at]?.chatId ?? '')) at--
                const last = msgs[at]
                // A continued input keeps its row, and its role until the end.
                if (!last || (last.role !== 'char' && !continuesInput) || typeof last.data !== 'string') return
                const isNewOrUpdated =
                    at + 1 > msgCountBeforeSend ||
                    (last.chatId ?? '') !== prevLastChatId ||
                    last.data !== prevLastData
                // Output triggers and plugins can still run for minutes after this.
                const complete = !found.chat.isStreaming
                if (!isNewOrUpdated || (last.data === lastStreamedText && complete === lastComplete)) return
                lastStreamedText = last.data
                lastComplete = complete
                sendEvent({
                    type: 'stream', jobId, chaId, chatId, text: last.data,
                    ...(continueInputId ? { separateContinuation: true } : {}),
                    ...(continuesInput ? { continuesInput: true } : {}),
                    ...(complete ? { complete: true } : {}),
                })
            }, STREAM_POLL_INTERVAL_MS)
            // Forward sendChat's stage (1 prompt, 2 memory, 3 request, 4 post-process)
            // so the phone's progress ring shows the same colors as a local send.
            // Skip the stage left over from the previous job (subscribe fires at once).
            let lastStage = get(chatProcessStage)
            let unsubscribeStage: (() => void) | null = chatProcessStage.subscribe((stage) => {
                if (stage > 0 && stage !== lastStage) {
                    lastStage = stage
                    sendEvent({ type: 'stage', jobId, stage })
                }
            })
            const stopStreamPoll = () => {
                if (streamTimer !== null) {
                    clearInterval(streamTimer)
                    streamTimer = null
                }
                if (unsubscribeStage) {
                    unsubscribeStage()
                    unsubscribeStage = null
                }
            }
            current.stopStreamPoll = stopStreamPoll

            registerAbort(genKey, abortController)
            let generated = false
            const outputs = new Set<string>()
            const failedDisplays = new Set<string>()
            let displayError: string | undefined
            let runError: unknown = null
            let detached = false
            let ttsError: string | undefined
            let emotionError: string | undefined
            let translated = false
            let translationError: string | undefined
            let failedTranslationMessageIds: string[] = []
            let suggestError: string | undefined
            const sendStartedAt = Date.now()
            let completionInfo: { elapsedMs: number; character: string } | null = null
            const emotionContext = emotionPublisher.prepareJobContext(chaId, chatId)
            const clearTtsHandlers = setCoreTtsHandlers(
                async (payload) => {
                    if (abortController.signal.aborted || detached) return
                    const relayErr = await dispatchCoreTts(chaId, chatId, payload, abortController.signal)
                    if (relayErr && !ttsError) ttsError = relayErr
                },
                (err) => {
                    if (!ttsError) ttsError = err
                },
                hasConnectedTtsReceivers,
            )
            try {
                const sendPromise = req.resumeReply ? takeOverReply(
                    req.resumeReply,
                    () => findHydratedChat(chaId, chatId),
                    abortController.signal,
                ).then((id) => {
                    outputs.add(id)
                    const written = findHydratedChat(chaId, chatId)?.chat.message.find((m) => m?.chatId === id)
                    // As the live path does with the row a continuation starts in.
                    if (written && id === continueInputId) Object.assign(written, { role: 'char', saying: chaId })
                    return true
                }) : sendChat(-1, {
                    signal: abortController.signal,
                    onOutputMessage: (id) => {
                        outputs.add(id)
                        capturedAlertError = null
                    },
                    onGenerationComplete: (info) => {
                        completionInfo = info
                    },
                    ...(mode === 'continue' ? { continue: true, continueInputId } : {}),
                    // Text in the box when "continue" was pressed: the message is
                    // added first, then continued, as in the original.
                    ...(continuesInput ? { continue: true } : {}),
                    // Inline errors bypass the normal alert listener.
                    onGenerationError: (error) => {
                        if (running === current) capturedAlertError = error
                    },
                })
                const raceResult = await Promise.race([
                    sendPromise.then(
                        (value) => ({ kind: 'settled' as const, value }),
                        (error) => ({ kind: 'rejected' as const, error }),
                    ),
                    forceReleasePromise,
                ])
                if (raceResult === 'force-released') {
                    detached = true
                    sendPromise.catch(() => {})
                } else if (raceResult.kind === 'rejected') {
                    runError = raceResult.error
                } else {
                    generated = raceResult.value
                }
            } catch (err) {
                runError = err
            } finally {
                clearTtsHandlers()
                stopStreamPoll()
                endGeneration(genKey, { controller: abortController })
                clearPendingSend(genKey)
            }
            if (!detached) {
            }

            if (generated && !detached && !abortController.signal.aborted && !runError && capturedAlertError) {
                if (char.viewScreen === 'emotion' || char.viewScreen === 'imggen') {
                    if (!alertErrorShown(current, capturedAlertError)) emotionError = capturedAlertError
                }
            }

            if (rerollState) {
                if (detached || abortController.signal.aborted || runError || !generated) {
                    restoreRerollOriginal()
                } else {
                    const found = findHydratedChat(chaId, chatId)
                    if (found) {
                        const currentMsgs = found.chat.message
                        const originalIds = new Set(rerollState.originalMessages.map((m: any) => m.chatId).filter(Boolean))
                        const newLastMsg = getLastCharMsg(currentMsgs)
                        if (!newLastMsg?.chatId || originalIds.has(newLastMsg.chatId)) {
                            found.chat.message = rerollState.originalMessages
                            outputs.clear()
                        } else {
                            if (rerollState.trailingComments.length > 0) {
                                currentMsgs.push(...rerollState.trailingComments)
                                found.chat.message = currentMsgs
                            }
                            if (!newLastMsg.swipes) {
                                newLastMsg.swipes = [...rerollState.savedSwipes, newLastMsg.data]
                                newLastMsg.swipeId = newLastMsg.swipes.length - 1
                            }
                        }
                    }
                }
            }

            // A failed continuation has no submitted draft. Drop only the
            // untouched temporary row, preserving partial replies and plugin edits.
            if (continueInputId && (!generated || detached || abortController.signal.aborted || runError)) {
                const messages = findHydratedChat(chaId, chatId)?.chat.message
                const last = messages?.at(-1)
                if (last?.chatId === continueInputId && last.data === '*says nothing*') messages?.pop()
            }

            if (mode === 'continue' && generated && !detached && !abortController.signal.aborted && !runError) {
                const foundContinue = findHydratedChat(chaId, chatId)
                if (foundContinue) {
                    foundContinue.chat.suggestMessages = []
                }
            }

            const renderer = display
            // Pages wait for the drawn reply only, not for translation or suggestions.
            let markDrawn = () => {}
            const drawn = new Promise<void>((resolve) => { markDrawn = resolve })
            const postSaveOutputs = async () => {
                if (!generated || detached || runError || abortController.signal.aborted) return
                // Only the engine knows which output survived output triggers,
                // continuation, and reroll. Never infer it from the last row.
                if (renderer) {
                    for (const id of outputs) {
                        if (abortController.signal.aborted) break
                        try {
                            await renderer.render({ chaId, chatId }, id, abortController.signal)
                        } catch (error) {
                            if (!abortController.signal.aborted) {
                                console.error('[core] output display failed', error)
                                failedDisplays.add(id)
                                displayError ??= errorToString(error)
                            }
                        }
                    }
                }
                markDrawn()
                if (abortController.signal.aborted) return

                // Publish CharEmotion / imggen state after the chat body is safely committed.
                const foundAfter = findHydratedChat(chaId, chatId)
                const viewScreen = foundAfter?.char.viewScreen ?? char.viewScreen
                const emotionOutcome = await emotionPublisher.collectAndPublish(emotionContext, viewScreen)
                if (emotionOutcome.error && !emotionError) {
                    emotionError = emotionOutcome.error
                }

                // Auto-translate newly committed outputs into persistent KV caches
                // so any device reconnecting later reuses the server's translation.
                if (outputs.size > 0 && !abortController.signal.aborted) {
                    const translateOutcome = await autoTranslateCommittedOutputs(
                        { chaId, chatId },
                        outputs,
                        {
                            signal: abortController.signal,
                            failedDisplays,
                            display: renderer ? { lookup: (t, input) => renderer.lookup(t, input) } : undefined,
                        },
                    )
                    if (translateOutcome.translated) {
                        translated = true
                    }
                    if (translateOutcome.failedMessageIds.length > 0) {
                        failedTranslationMessageIds = translateOutcome.failedMessageIds
                    }
                    if (translateOutcome.error) {
                        translationError = translateOutcome.error
                    }
                }

                // Auto suggestions: run once on the server only when enabled and
                // after the reply body has already been saved (Pass 1 of saveFinalChat).
                // Failure is isolated into suggestError so the reply body is preserved.
                if (
                    outputs.size > 0 &&
                    !abortController.signal.aborted &&
                    shouldServerAutoSuggest(getDatabase()) &&
                    hasConfirmedCharSuggestTarget(findHydratedChat(chaId, chatId)?.chat.message, outputs)
                ) {
                    const suggestOutcome = await generateServerAutoSuggestions(
                        { chaId, chatId },
                        { signal: abortController.signal, outputIds: outputs },
                    )
                    if (suggestOutcome.error) {
                        suggestError = suggestOutcome.error
                    }
                }
            }

            // Save the answer before awaiting a plugin. saveFinalChat repeats
            // the write, not the hooks, if they mutate the chat in the meantime.
            const done = persistResult(postSaveOutputs)
            pendingDisplay = { chatId, outputs, done: firstOf(drawn, done) }
            try {
                await done
            } finally {
                pendingDisplay = null
            }

            if (detached || abortController.signal.aborted) {
                finalize('aborted')
            } else if (runError) {
                finalize('error', errorToString(runError))
            } else if (!generated && capturedAlertError && !alertErrorShown(current, capturedAlertError)) {
                finalize('error', capturedAlertError)
            } else if (generated) {
                const info = completionInfo ?? {
                    elapsedMs: Math.max(0, Date.now() - sendStartedAt),
                    character: char.name ?? '',
                }
                finalize('done', undefined, {
                    generated: true,
                    elapsedMs: info.elapsedMs,
                    character: info.character,
                    ...(translated ? { translated: true } : {}),
                    ...(translationError ? { translationError } : {}),
                    ...(failedTranslationMessageIds.length > 0 ? { failedTranslationMessageIds } : {}),
                    ...(displayError ? { displayError } : {}),
                    ...(emotionError ? { emotionError } : {}),
                    ...(ttsError ? { ttsError } : {}),
                    ...(suggestError ? { suggestError } : {}),
                })
            } else {
                // sendChat can also stop quietly (a script's stopChat, e.g. a
                // "/command" handled by Lua). The phone shows nothing for that.
                finalize('done')
            }
        } catch (err) {
            console.error(`[core] job ${jobId} failed:`, err)
            restoreRerollOriginal()
            if (hydrated && rerollState && !abortController.signal.aborted) {
                // Reroll restored the original messages; persist them in case
                // anything saved the popped state mid-run.
                try {
                    await persistResult()
                } catch (saveErr) {
                    console.error(`[core] failed to save restored chat ${chatId}:`, saveErr)
                }
            }
            if (hydrated && abortController.signal.aborted) {
                try {
                    await persistResult()
                } catch (saveErr) {
                    console.error(`[core] failed to save aborted chat ${chatId}:`, saveErr)
                    finalize('error', errorToString(saveErr))
                    return
                }
                finalize('aborted')
            } else {
                finalize('error', errorToString(err))
            }
        } finally {
            current.stopStreamPoll?.()
            try {
                await tick()
            } finally {
                if (running === current) {
                    running = null
                }
                if ((current.edited || (savingFinal && !current.saved)) && findHydratedChat(chaId, chatId)) {
                    trackChatForSave(chaId, chatId)
                    void requestImmediateSave()
                }
                capturedAlertError = null
            }
        }
    }

    async function executeBatchJob(req: BatchJobRequest): Promise<void> {
        const { jobId, chaId, chatId, batchKind } = req
        const genKey = chatGenKey(chatId)
        const startedAt = Date.now()
        const abortController = new AbortController()
        let resolveForceRelease!: () => void
        const forceReleasePromise = new Promise<'force-released'>((resolve) => {
            resolveForceRelease = () => resolve('force-released')
        })
        const current: RunningJob = {
            jobId,
            chatId,
            genKey,
            abortController,
            reported: false,
            forceRelease: resolveForceRelease,
        }
        running = current
        capturedAlertError = null

        const progress: BatchProgress = {
            total: batchKind === 'multisend' && Array.isArray(req.items) ? req.items.length : 0,
            completed: 0,
            succeeded: 0,
            failed: 0,
            skipped: 0,
        }
        const failures: BatchFailure[] = []

        const finalizeBatch = (state: Exclude<JobState, 'started'>, error?: string) => {
            if (current.reported) return
            current.reported = true
            delete progress.currentIndex
            delete progress.currentStage
            progress.skipped = Math.max(0, progress.total - progress.completed)
            if (state === 'aborted' || state === 'error') {
                closeOrphanedChatStatuses(chatId, state === 'aborted' ? 'aborted' : 'failed')
            }
            if (progress.completed > 0) lastReply = { startedAt, endedAt: Date.now() }
            reportBatchFinished(jobId, state, progress, failures, error, current.reloadDisplay)
        }

        reportJob(jobId, 'started')

        let hydrated = false
        let detached = false
        let savingFinal = false
        let fatalError: string | undefined
        let parsedPo: ReturnType<typeof parsePoFile> | null = null
        let outputPoFileName = 'translated.po'
        const poTranslations = new Map<number, string>()
        let lastUploadedPoCount = 0

        const persistBatchChat = async (
            afterFirstSave?: () => Promise<void>,
            markFinalSaved = false,
        ) => {
            savingFinal = true
            let after = afterFirstSave
            await saveFinalChat(
                () => findHydratedChat(chaId, chatId)?.chat,
                async () => {
                    await saveTargetChat(chaId, chatId)
                    const hook = after
                    after = undefined
                    await hook?.()
                },
                () => {
                    if (markFinalSaved) current.saved = true
                },
            )
        }

        const recordPostprocessError = (currentErr: string | undefined, nextErr: string): string =>
            currentErr ? `${currentErr}; ${nextErr}` : nextErr

        const uploadPartialPoIfNeeded = async () => {
            if (batchKind !== 'po' || !parsedPo?.ok || poTranslations.size === 0 || poTranslations.size === lastUploadedPoCount) {
                return
            }
            const rebuilt = rebuildPoFile(parsedPo.file, poTranslations)
            const uploadErr = await uploadPoArtifact(
                jobId,
                outputPoFileName,
                rebuilt,
                poTranslations.size,
                progress.total,
                poTranslations.size < progress.total,
            )
            if (uploadErr) {
                const artifactIndex = Math.max(1, progress.completed)
                failures.push({ index: artifactIndex, stage: 'save', error: uploadErr })
                if (!fatalError) fatalError = uploadErr
                reportBatchProgress(jobId, progress, failures)
            } else {
                lastUploadedPoCount = poTranslations.size
            }
        }

        try {
            await applyPendingRemoteDbEvents()
            await syncPluginsIfChanged(abortController.signal)
            const inflightReload = reloadingChats.get(chatId)
            if (inflightReload) {
                await inflightReload
            }
            if (abortController.signal.aborted) {
                finalizeBatch('aborted')
                return
            }

            if (batchKind === 'po') {
                parsedPo = parsePoFile(typeof req.content === 'string' ? req.content : '')
                if (!parsedPo.ok) {
                    throw new Error(parsedPo.error)
                }
                if (parsedPo.file.entries.length === 0) {
                    throw new Error('No translatable entries found in .po file')
                }
                progress.total = parsedPo.file.entries.length
                outputPoFileName = deriveTranslatedPoFileName(req.fileName)
            } else {
                const items = Array.isArray(req.items) ? req.items : []
                if (items.length === 0) {
                    throw new Error('No /multisend items provided')
                }
                progress.total = items.length
            }

            const db = getDatabase()
            const charIdx = db.characters.findIndex((c) => c?.chaId === chaId)
            if (charIdx === -1) {
                throw new Error(`Character not found: ${chaId}`)
            }
            const char = db.characters[charIdx]
            const chatIdx = char.chats.findIndex((c) => c?.id === chatId)
            if (chatIdx === -1) {
                throw new Error(`Chat not found: ${chatId}`)
            }
            if (get(generationStates).has(genKey)) {
                throw new Error(`Chat is already generating: ${chatId}`)
            }

            char.chatPage = chatIdx
            selectedCharID.set(charIdx)

            const existingSlot = char.chats[chatIdx]
            if (existingSlot && !existingSlot._placeholder) {
                char.chats[chatIdx] = stubToPlaceholder(chatToStub(existingSlot))
            }
            const activeChat = await ensureChatHydrated(char.chats, chatIdx, char.chaId)
            if (!activeChat || activeChat._placeholder) {
                throw new Error(`Failed to hydrate chat: ${chaId}/${chatId}`)
            }
            hydrated = true
            current.editable = true
            loadRoomToggles(activeChat)
            reportBatchProgress(jobId, progress, failures)

            const poEntries = batchKind === 'po' && parsedPo?.ok ? parsedPo.file.entries : null
            const multisendItems = batchKind === 'multisend' ? (req.items ?? []) : null
            const renderer = display
            let lastItemOutputIds: ReadonlySet<string> | null = null

            for (let i = 0; i < progress.total; i++) {
                if (detached || abortController.signal.aborted) break
                lastItemOutputIds = null

                const pinned = findHydratedChat(chaId, chatId)
                if (!pinned) {
                    fatalError = `Chat disappeared during batch: ${chatId}`
                    break
                }
                const pinnedCharIdx = getDatabase().characters.findIndex((c) => c?.chaId === chaId)
                if (pinnedCharIdx === -1) {
                    fatalError = `Character disappeared during batch: ${chaId}`
                    break
                }
                pinned.char.chatPage = pinned.chatIdx
                selectedCharID.set(pinnedCharIdx)

                const itemIndex = i + 1
                const itemText = poEntries
                    ? buildPoEntryPrompt(poEntries[i])
                    : multisendItems![i]

                // Stage 1: input preparation + durable save before calling the model.
                // Only explicit `/multisend clear|||` clears existing chat history;
                // `.po` and regular `/multisend` append to existing room history.
                progress.currentIndex = itemIndex
                progress.currentStage = 'input'
                reportBatchProgress(jobId, progress, failures)

                const beforeMessages = cloneMessages(pinned.chat.message)
                const beforeSuggest = Array.isArray(pinned.chat.suggestMessages)
                    ? [...pinned.chat.suggestMessages]
                    : undefined
                const restoreItemChat = () => {
                    const f = findHydratedChat(chaId, chatId)
                    if (f) {
                        f.chat.message = beforeMessages
                        f.chat.suggestMessages = beforeSuggest
                    }
                }

                try {
                    if (batchKind === 'multisend' && req.clearMode === true) {
                        pinned.chat.message = []
                    }
                    pinned.chat.suggestMessages = []
                    appendPreparedMessage(pinned.chat, itemText)
                } catch (err) {
                    restoreItemChat()
                    if (abortController.signal.aborted) break
                    failures.push({ index: itemIndex, stage: 'input', error: errorToString(err) })
                    progress.failed += 1
                    progress.completed += 1
                    reportBatchProgress(jobId, progress, failures)
                    continue
                }

                if (abortController.signal.aborted) {
                    restoreItemChat()
                    break
                }

                try {
                    await saveTargetChat(chaId, chatId)
                } catch (saveErr) {
                    restoreItemChat()
                    const errMsg = errorToString(saveErr)
                    failures.push({ index: itemIndex, stage: 'save', error: errMsg })
                    progress.failed += 1
                    progress.completed += 1
                    fatalError = errMsg
                    reportBatchProgress(jobId, progress, failures)
                    break
                }

                // Stage 2: generation
                progress.currentStage = 'generate'
                reportBatchProgress(jobId, progress, failures)

                const itemOutputs = new Set<string>()
                let itemGenerated = false
                let itemRunError: unknown = null
                let itemTtsError: string | undefined
                capturedAlertError = null

                // Only stream chat replies for /multisend; never emit raw .po file
                // translations over SSE stream frames.
                let streamTimer: ReturnType<typeof setInterval> | null = null
                if (batchKind === 'multisend') {
                    const beforeLen = pinned.chat.message.length
                    const prevLast = pinned.chat.message[beforeLen - 1]
                    const prevLastId = prevLast?.chatId ?? ''
                    const prevLastData = typeof prevLast?.data === 'string' ? prevLast.data : ''
                    let lastStreamed: string | null = null
                    let lastComplete = false
                    streamTimer = setInterval(() => {
                        const f = findHydratedChat(chaId, chatId)
                        if (!f) return
                        const msgs = f.chat.message
                        if (!Array.isArray(msgs) || msgs.length === 0) return
                        const last = msgs[msgs.length - 1]
                        if (!last || last.role !== 'char' || typeof last.data !== 'string') return
                        const changed =
                            msgs.length > beforeLen ||
                            (last.chatId ?? '') !== prevLastId ||
                            last.data !== prevLastData
                        const complete = !f.chat.isStreaming
                        if (!changed || (last.data === lastStreamed && complete === lastComplete)) return
                        lastStreamed = last.data
                        lastComplete = complete
                        sendEvent({ type: 'stream', jobId, chaId, chatId, text: last.data, ...(complete ? { complete: true } : {}) })
                    }, STREAM_POLL_INTERVAL_MS)
                }
                const stopItemPoll = () => {
                    if (streamTimer !== null) {
                        clearInterval(streamTimer)
                        streamTimer = null
                    }
                }
                current.stopStreamPoll = stopItemPoll

                const emotionContext = batchKind === 'multisend'
                    ? emotionPublisher.prepareJobContext(chaId, chatId)
                    : null

                // Never run TTS for `.po` batches. For `/multisend`, only synthesize
                // when at least one device SSE stream is actively connected.
                const clearItemTtsHandlers = batchKind === 'multisend'
                    ? setCoreTtsHandlers(
                        async (payload) => {
                            if (abortController.signal.aborted || detached) return
                            const relayErr = await dispatchCoreTts(chaId, chatId, payload, abortController.signal)
                            if (relayErr) itemTtsError = recordPostprocessError(itemTtsError, relayErr)
                        },
                        (err) => {
                            itemTtsError = recordPostprocessError(itemTtsError, err)
                        },
                        hasConnectedTtsReceivers,
                    )
                    : setCoreTtsHandlers(null, null)

                registerAbort(genKey, abortController)
                try {
                    const sendPromise = sendChat(-1, {
                        signal: abortController.signal,
                        onOutputMessage: (id) => {
                            itemOutputs.add(id)
                            capturedAlertError = null
                        },
                        onGenerationError: (err) => {
                            if (running === current) capturedAlertError = err
                        },
                    })
                    const raceResult = await Promise.race([
                        sendPromise.then(
                            (value) => ({ kind: 'settled' as const, value }),
                            (error) => ({ kind: 'rejected' as const, error }),
                        ),
                        forceReleasePromise,
                    ])
                    if (raceResult === 'force-released') {
                        detached = true
                        sendPromise.catch(() => {})
                    } else if (raceResult.kind === 'rejected') {
                        itemRunError = raceResult.error
                    } else {
                        itemGenerated = raceResult.value
                    }
                } catch (err) {
                    itemRunError = err
                } finally {
                    clearItemTtsHandlers()
                    stopItemPoll()
                    endGeneration(genKey, { controller: abortController })
                    clearPendingSend(genKey)
                }

                if (detached || abortController.signal.aborted) {
                    break
                }

                if (itemRunError || !itemGenerated) {
                    const errMsg = itemRunError
                        ? errorToString(itemRunError)
                        : (capturedAlertError || 'Generation failed')
                    // Keep the saved user prompt (and any prior history / completed items)
                    // consistent on disk via saveFinalChat.
                    try {
                        await persistBatchChat(undefined, false)
                    } catch (saveErr) {
                        const saveMsg = errorToString(saveErr)
                        failures.push({ index: itemIndex, stage: 'generate', error: errMsg })
                        failures.push({ index: itemIndex, stage: 'save', error: saveMsg })
                        progress.failed += 1
                        progress.completed += 1
                        fatalError = saveMsg
                        reportBatchProgress(jobId, progress, failures)
                        break
                    }
                    failures.push({ index: itemIndex, stage: 'generate', error: errMsg })
                    progress.failed += 1
                    progress.completed += 1
                    reportBatchProgress(jobId, progress, failures)
                    continue
                }

                // Stage 3 & 4 (P0): save confirmed output FIRST via saveFinalChat,
                // then run optional display/emotion/autoTranslate post-processing inside
                // Pass 1's hook so any chat mutation triggers Pass 2 automatically.
                let postprocessError: string | undefined = itemTtsError
                let markDrawn = () => {}
                const drawn = new Promise<void>((resolve) => { markDrawn = resolve })
                const postSaveItem = async () => {
                    if (detached || abortController.signal.aborted) return
                    progress.currentStage = 'postprocess'
                    reportBatchProgress(jobId, progress, failures)

                    if (poEntries) {
                        const foundNow = findHydratedChat(chaId, chatId)
                        let translatedText: string | null = null
                        if (foundNow && itemOutputs.size > 0) {
                            for (let m = foundNow.chat.message.length - 1; m >= 0; m--) {
                                const msg = foundNow.chat.message[m]
                                if (msg?.role === 'char' && msg.chatId && itemOutputs.has(msg.chatId) && typeof msg.data === 'string') {
                                    translatedText = msg.data
                                    break
                                }
                            }
                        }
                        if (translatedText === null) {
                            postprocessError = recordPostprocessError(postprocessError, 'No translated output message produced')
                        } else {
                            poTranslations.set(poEntries[i].index, translatedText)
                        }
                    } else {
                        const failedDisplays = new Set<string>()
                        if (renderer) {
                            for (const id of itemOutputs) {
                                if (abortController.signal.aborted) break
                                try {
                                    await renderer.render({ chaId, chatId }, id, abortController.signal)
                                } catch (err) {
                                    if (!abortController.signal.aborted) {
                                        failedDisplays.add(id)
                                        postprocessError = recordPostprocessError(postprocessError, errorToString(err))
                                    }
                                }
                            }
                        }
                        markDrawn()
                        if (!abortController.signal.aborted && emotionContext) {
                            const foundAfter = findHydratedChat(chaId, chatId)
                            const viewScreen = foundAfter?.char.viewScreen ?? char.viewScreen
                            const emotionOutcome = await emotionPublisher.collectAndPublish(emotionContext, viewScreen)
                            if (emotionOutcome.error) {
                                postprocessError = recordPostprocessError(postprocessError, emotionOutcome.error)
                            }
                            if (capturedAlertError && (viewScreen === 'emotion' || viewScreen === 'imggen')) {
                                postprocessError = recordPostprocessError(postprocessError, capturedAlertError)
                                capturedAlertError = null
                            }
                        }
                        if (!abortController.signal.aborted && itemOutputs.size > 0) {
                            const translateOutcome = await autoTranslateCommittedOutputs(
                                { chaId, chatId },
                                itemOutputs,
                                {
                                    signal: abortController.signal,
                                    failedDisplays,
                                    display: renderer ? { lookup: (t, input) => renderer.lookup(t, input) } : undefined,
                                },
                            )
                            if (translateOutcome.error) {
                                postprocessError = recordPostprocessError(postprocessError, translateOutcome.error)
                            }
                        }
                    }
                    progress.currentStage = 'save'
                    reportBatchProgress(jobId, progress, failures)
                }

                progress.currentStage = 'save'
                reportBatchProgress(jobId, progress, failures)

                const itemSaveDone = persistBatchChat(postSaveItem, false)
                pendingDisplay = { chatId, outputs: itemOutputs, done: firstOf(drawn, itemSaveDone) }
                try {
                    await itemSaveDone
                } catch (saveErr) {
                    const errMsg = errorToString(saveErr)
                    if (postprocessError) {
                        failures.push({ index: itemIndex, stage: 'postprocess', error: postprocessError })
                    }
                    failures.push({ index: itemIndex, stage: 'save', error: errMsg })
                    progress.failed += 1
                    progress.completed += 1
                    fatalError = errMsg
                    reportBatchProgress(jobId, progress, failures)
                    break
                } finally {
                    pendingDisplay = null
                }

                if (detached || abortController.signal.aborted) {
                    break
                }

                if (poEntries && parsedPo?.ok && !postprocessError) {
                    const rebuilt = rebuildPoFile(parsedPo.file, poTranslations)
                    const uploadErr = await uploadPoArtifact(
                        jobId,
                        outputPoFileName,
                        rebuilt,
                        poTranslations.size,
                        progress.total,
                        poTranslations.size < progress.total,
                    )
                    if (uploadErr) {
                        failures.push({ index: itemIndex, stage: 'save', error: uploadErr })
                        progress.failed += 1
                        progress.completed += 1
                        fatalError = uploadErr
                        reportBatchProgress(jobId, progress, failures)
                        break
                    }
                    lastUploadedPoCount = poTranslations.size
                }

                if (postprocessError) {
                    failures.push({ index: itemIndex, stage: 'postprocess', error: postprocessError })
                    progress.failed += 1
                } else {
                    progress.succeeded += 1
                    lastItemOutputIds = itemOutputs.size > 0 ? itemOutputs : null
                }
                progress.completed += 1
                reportBatchProgress(jobId, progress, failures)
            }

            // Final auto-suggest pass for /multisend (at most once on final reply, never for .po).
            // Only suggest when the final turn produced a newly confirmed valid char message
            // that is still the room's actual last message; never bill for failed or earlier items.
            if (
                batchKind === 'multisend' &&
                !detached &&
                !abortController.signal.aborted &&
                !fatalError &&
                lastItemOutputIds !== null &&
                shouldServerAutoSuggest(getDatabase()) &&
                hasConfirmedCharSuggestTarget(findHydratedChat(chaId, chatId)?.chat.message, lastItemOutputIds)
            ) {
                const suggestIndex = Math.max(1, progress.completed)
                progress.currentIndex = suggestIndex
                progress.currentStage = 'postprocess'
                reportBatchProgress(jobId, progress, failures)
                try {
                    const suggestOutcome = await generateServerAutoSuggestions(
                        { chaId, chatId },
                        { signal: abortController.signal, outputIds: lastItemOutputIds },
                    )
                    if (suggestOutcome.error) {
                        failures.push({ index: suggestIndex, stage: 'postprocess', error: suggestOutcome.error })
                        reportBatchProgress(jobId, progress, failures)
                    }
                } catch (err) {
                    if (!abortController.signal.aborted) {
                        failures.push({ index: suggestIndex, stage: 'postprocess', error: errorToString(err) })
                        reportBatchProgress(jobId, progress, failures)
                    }
                }
            }

            // Ensure any partial .po artifact is persisted even if stopped mid-run.
            await uploadPartialPoIfNeeded()

            // Final durable save via saveFinalChat: only marks current.saved = true when the
            // save succeeds without error; save failures never get masked as saved or success.
            if (hydrated && !detached && !fatalError) {
                const finalIndex = Math.max(1, progress.completed)
                progress.currentIndex = finalIndex
                progress.currentStage = 'save'
                reportBatchProgress(jobId, progress, failures)
                try {
                    await persistBatchChat(undefined, true)
                } catch (saveErr) {
                    const errMsg = errorToString(saveErr)
                    failures.push({ index: finalIndex, stage: 'save', error: errMsg })
                    fatalError = errMsg
                    reportBatchProgress(jobId, progress, failures)
                }
            }

            if (fatalError) {
                finalizeBatch('error', fatalError)
            } else if (detached || abortController.signal.aborted) {
                finalizeBatch('aborted')
            } else if (progress.succeeded === 0 && progress.failed > 0) {
                finalizeBatch('error', failures[0]?.error || 'Batch failed')
            } else {
                finalizeBatch('done')
            }
        } catch (err) {
            console.error(`[core] batch job ${jobId} failed:`, err)
            await uploadPartialPoIfNeeded()
            if (hydrated && !detached && abortController.signal.aborted && !fatalError) {
                try {
                    await persistBatchChat(undefined, true)
                } catch (saveErr) {
                    fatalError = errorToString(saveErr)
                }
            }
            if (fatalError) {
                finalizeBatch('error', fatalError)
            } else if (abortController.signal.aborted) {
                finalizeBatch('aborted')
            } else {
                finalizeBatch('error', errorToString(err))
            }
        } finally {
            current.stopStreamPoll?.()
            try {
                await tick()
            } finally {
                if (running === current) {
                    running = null
                }
                if ((current.edited || (savingFinal && !current.saved)) && findHydratedChat(chaId, chatId)) {
                    trackChatForSave(chaId, chatId)
                    void requestImmediateSave()
                }
                capturedAlertError = null
            }
        }
    }

    async function appendPreviewUserMessage(
        charIdx: number,
        chatIdx: number,
        text: string,
        signal: AbortSignal,
    ): Promise<string | null> {
        const char = DBState.db.characters[charIdx]
        const activeChat = char.chats[chatIdx]
        const cha = activeChat.message
        if (text === '') return appendEmptyInput(activeChat) ?? null
        const msgId = v4()

        if (char.type === 'character') {
            const data = await processScript(char, text, 'editinput', {}, signal)
            signal.throwIfAborted()
            cha.push({
                role: 'user',
                data,
                time: Date.now(),
                name: null,
                chatId: msgId,
            })
        } else {
            cha.push({
                role: 'user',
                data: text,
                time: Date.now(),
                name: null,
                chatId: msgId,
            })
        }

        DBState.db.characters[charIdx].chats[chatIdx].message = cha
        return msgId
    }

    async function executePreview(req: PreviewRequest): Promise<void> {
        const { requestId, chaId, chatId, text } = req
        const genKey = chatGenKey(chatId)
        const abortController = new AbortController()
        previewingChatId = chatId
        activePreview = { requestId, controller: abortController }
        capturedPreviewAlertError = null

        let prevCharIdx: number | null = null
        let prevChatPage: number | null = null
        let targetChar: any = null
        let activeChat: any = null
        let appendedMsgId: string | null = null

        try {
            await applyPendingRemoteDbEvents()
            await syncPluginsIfChanged(abortController.signal)
            abortController.signal.throwIfAborted()
            const inflightReload = reloadingChats.get(chatId)
            if (inflightReload) {
                await inflightReload
            }
            const db = getDatabase()
            const charIdx = db.characters.findIndex((c) => c?.chaId === chaId)
            if (charIdx === -1) {
                throw new Error(`Character not found: ${chaId}`)
            }
            const char = db.characters[charIdx]
            const chatIdx = char.chats.findIndex((c) => c?.id === chatId)
            if (chatIdx === -1) {
                throw new Error(`Chat not found: ${chatId}`)
            }
            if (get(generationStates).has(genKey)) {
                throw new Error(`Chat is already generating: ${chatId}`)
            }

            prevCharIdx = get(selectedCharID)
            prevChatPage = char.chatPage
            targetChar = char
            char.chatPage = chatIdx
            selectedCharID.set(charIdx)

            // Use the already formatted source without replaying display hooks.
            if (req.bodyTranslation) {
                const { index, messageId, regenerate } = req.bodyTranslation
                const chat = await ensureChatHydrated(char.chats, chatIdx, chaId)
                if (!chat || chat._placeholder || !text || db.translatorType === 'none') {
                    throw new Error('Message unavailable for translation')
                }
                const msg = chat.message[index]
                if (index >= 0 && (!msg || (messageId && msg.chatId !== messageId))) {
                    throw new Error('Message changed before translation')
                }
                loadRoomToggles(chat)
                abortController.signal.throwIfAborted()
                let error: string | undefined
                let fresh = false
                // A plugin provider may ignore AbortSignal. Release only this wait on timeout.
                const value = await awaitPluginCall(translateHTML(text, false, req.bodyTranslation.summary ? '' : createSimpleCharacter(char), index, regenerate, {
                    abortSignal: abortController.signal,
                    onCacheState: cached => { fresh = !cached },
                    onError: msg => { error = msg },
                    onPersistError: err => { error = errorToString(err) },
                }), abortController.signal)
                abortController.signal.throwIfAborted()
                if (error || capturedPreviewAlertError) throw new Error(error || capturedPreviewAlertError || 'Translation failed')
                sendEvent({ type: 'preview-result', requestId, ok: true, prompt: { value, fresh } })
                return
            }

            // Draft translation is read-only. Never replace the live chat with
            // a preview copy or invoke the input hooks before the user submits.
            if (typeof req.translateReverse === 'boolean') {
                if (!text || !db.translator || db.translatorType === 'none') throw new Error('Input translation is disabled')
                const chat = await ensureChatHydrated(char.chats, chatIdx, char.chaId)
                if (!chat || chat._placeholder) throw new Error('Chat unavailable for translation')
                loadRoomToggles(chat)
                abortController.signal.throwIfAborted()
                let error: string | undefined
                const translation = await awaitPluginCall(translate(text, req.translateReverse, {
                    abortSignal: abortController.signal, onError: msg => { error = msg },
                }), abortController.signal)
                abortController.signal.throwIfAborted()
                if (error || capturedPreviewAlertError) throw new Error(error || capturedPreviewAlertError || 'Translation failed')
                sendEvent({ type: 'preview-result', requestId, ok: true, prompt: translation })
                return
            }

            const existingSlot = char.chats[chatIdx]
            if (existingSlot && !existingSlot._placeholder) {
                char.chats[chatIdx] = stubToPlaceholder(chatToStub(existingSlot))
            }
            activeChat = await ensureChatHydrated(char.chats, chatIdx, char.chaId)
            if (!activeChat || activeChat._placeholder) {
                throw new Error(`Failed to hydrate chat: ${chaId}/${chatId}`)
            }
            loadRoomToggles(activeChat)

            abortController.signal.throwIfAborted()
            if (typeof text === 'string') {
                appendedMsgId = await appendPreviewUserMessage(charIdx, chatIdx, text, abortController.signal)
            }

            registerAbort(genKey, abortController)
            let generated = false
            try {
                generated = await sendChat(-1, {
                    signal: abortController.signal,
                    preview: req.messagesOnly === true,
                    previewPrompt: !req.messagesOnly,
                })
            } finally {
                endGeneration(genKey, { controller: abortController })
                clearPendingSend(genKey)
            }

            if (!generated) {
                throw new Error(capturedPreviewAlertError || 'sendChat preview failed')
            }

            let prompt: unknown = previewFormated
            if (!req.messagesOnly) {
                try {
                    prompt = JSON.parse(previewBody)
                } catch {
                    prompt = previewBody
                }
            }

            sendEvent({
                type: 'preview-result',
                requestId,
                ok: true,
                prompt,
            })
        } catch (err) {
            sendEvent({
                type: 'preview-result',
                requestId,
                ok: false,
                error: errorToString(err),
            })
        } finally {
            if (activeChat && appendedMsgId && Array.isArray(activeChat.message)) {
                const idx = activeChat.message.findIndex((m: any) => m?.chatId === appendedMsgId)
                if (idx !== -1) {
                    activeChat.message.splice(idx, 1)
                }
            }
            if (targetChar && activeChat && !activeChat._placeholder) {
                const slot = targetChar.chats.findIndex((chat: Chat) => chat?.id === chatId)
                if (slot >= 0) targetChar.chats[slot] = stubToPlaceholder(chatToStub(activeChat))
            }
            if (targetChar && prevChatPage !== null) {
                targetChar.chatPage = prevChatPage
            }
            if (prevCharIdx !== null) {
                selectedCharID.set(prevCharIdx)
            }
            try {
                await tick()
            } finally {
                previewingChatId = null
                activePreview = null
                capturedPreviewAlertError = null
            }
        }
    }

    // The client applies a chat's bound toggles when the user opens it, and what
    // they switch after that is saved before a send. So the open chat runs with
    // the current values; only another room's job needs its bound ones loaded.
    function loadRoomToggles(chat: Chat) {
        const otherRoom = activeChat?.chatId !== chat.id
        if (otherRoom || otherRoomToggles) loadTogglesFromChat(chat)
        otherRoomToggles = otherRoom
    }

    // Only the writer's persisted selection can move the idle core. UI snapshots
    // (including the empty screen during boot) and job targets are not navigation.
    async function selectIdleChat() {
        const desired = activeChat
        if (desired === undefined) return
        // A job that waits for plugins leaves the core idle meanwhile.
        const moved = () => disposed || desired !== activeChat || (queue.length > 0 && !waitsForPlugins(queue[0]))
        await applyPendingRemoteDbEvents()
        if (moved()) return
        const previous = idleChat
        const switching = previous?.chaId !== desired?.chaId || previous?.chatId !== desired?.chatId
        if (desired) await reloadingChats.get(desired.chatId)
        if (moved()) return
        const target = resolveActiveChat(getDatabase().characters, desired)
        if (target) {
            await ensureChatHydrated(target.char.chats, target.chatIdx, target.char.chaId)
        }
        if (moved()) return
        const releasePrevious = previous && switching && await flushSaves()
        if (moved()) return
        if (releasePrevious) {
            const old = findHydratedChat(previous.chaId, previous.chatId)
            if (old && !reloadingChats.has(previous.chatId)) {
                old.char.chats[old.chatIdx] = stubToPlaceholder(chatToStub(old.chat))
            }
        }
        const live = resolveActiveChat(getDatabase().characters, desired)
        const chat = live?.char.chats[live.chatIdx]
        if (!live || !chat || chat._placeholder) {
            selectedCharID.set(-1)
            idleChat = null
            display?.watch(null)
            return
        }
        live.char.chatPage = live.chatIdx
        selectedCharID.set(live.charIdx)
        loadRoomToggles(chat)
        idleChat = desired
        display?.watch(desired)
    }

    async function moveIdleChat() {
        selectionPending = false
        try {
            await selectIdleChat()
        } catch (error) {
            console.error('[core] could not load active chat', error)
            selectedCharID.set(-1)
            idleChat = null
            display?.watch(null)
        }
    }

    function refreshIdleChat() {
        if (activeChat === undefined) return
        selectionPending = true
        void drainQueue()
    }

    // A plugin can go on after its reply is done (ask a model, then draw the
    // images), and nothing says when it has finished. The next job, of this chat
    // or another, waits until the plugins have made no request for a while.
    function waitsForPlugins(next: QueueEntry): boolean {
        if (!lastReply || next.kind === 'preview') return false
        const sinceReply = Date.now() - lastReply.endedAt
        const hooks = pluginV2.chatOutput.size + pluginV2.replacerafterRequest.size + pluginV2.editoutput.size
        if (hooks > 0 && sinceReply < PLUGIN_WORK_MAX_MS && (
            sinceReply < PLUGIN_WORK_START_MS ||
            hasPluginRequestSince(lastReply.startedAt) ||
            (sincePluginWork() ?? Infinity) < PLUGIN_WORK_GAP_MS
        )) return true
        lastReply = null
        return false
    }

    async function drainQueue() {
        if (draining) return
        draining = true
        try {
            while (!disposed && connected && (queue.length > 0 || selectionPending)) {
                if (pluginReloadPromise) {
                    await pluginReloadPromise
                }
                if (disposed || !connected) break
                if (queue[0] && waitsForPlugins(queue[0])) {
                    // Previews are for the screen and do not wait.
                    const preview = queue.findIndex((entry) => entry.kind === 'preview')
                    if (preview > 0) {
                        queue.unshift(...queue.splice(preview, 1))
                    } else {
                        if (selectionPending) await moveIdleChat()
                        else await new Promise((r) => setTimeout(r, 200))
                        continue
                    }
                }
                // Keep the job cancellable in the queue until idle plugin writes
                // are durable. Marking it running first would block that save.
                const head = queue[0]
                if (head && findHydratedChat(head.chaId, head.chatId) &&
                    (head.kind !== 'preview' || (!head.bodyTranslation && head.translateReverse === undefined))) {
                    let failure: string | undefined
                    try {
                        if (!await flushSaves()) failure = 'Unable to save pending edits before reloading chat'
                    } catch (error) {
                        failure = errorToString(error) || 'Unable to save pending edits'
                    }
                    if (queue[0] !== head) continue
                    if (failure) {
                        queue.shift()
                        if (head.kind === 'preview') {
                            sendEvent({ type: 'preview-result', requestId: head.requestId, ok: false, error: failure })
                        } else {
                            reportJob(head.jobId, 'error', failure)
                        }
                        continue
                    }
                    if (disposed || !connected) break
                }
                const next = queue.shift()
                if (!next) {
                    await moveIdleChat()
                    continue
                }
                display?.freeze()
                if (next.kind === 'preview') {
                    await executePreview(next)
                    // A preview temporarily loads its own room's toggles,
                    // even when it restores the previous selection indices.
                    if (idleChat && idleChat.chatId !== next.chatId) {
                        const previous = findHydratedChat(idleChat.chaId, idleChat.chatId)
                        if (previous) loadRoomToggles(previous.chat)
                    }
                } else if (next.kind === 'batch') {
                    await executeBatchJob(next)
                } else {
                    await executeSendJob(next)
                }
                resumeDeferredDisplay()
                selectionPending = activeChat !== undefined
            }
        } finally {
            draining = false
            if (!disposed && pluginCheckDeferred && queue.length === 0) {
                pluginCheckDeferred = false
                void runScheduledPluginCheck()
            }
        }
    }

    function handleStop(jobId: string) {
        const queuedIdx = queue.findIndex((j) => (j.kind === 'send' || j.kind === 'batch') && j.jobId === jobId)
        if (queuedIdx !== -1) {
            queue.splice(queuedIdx, 1)
            reportJob(jobId, 'aborted')
            return
        }
        if (running && running.jobId === jobId) {
            const target = running
            target.abortController.abort()
            stopGeneration(target.genKey, {
                onForceReleased: (chatKey) => {
                    target.stopStreamPoll?.()
                    clearPendingSend(chatKey)
                    if (!target.reported) {
                        target.reported = true
                        reportJob(target.jobId, 'aborted', 'Force-released after stop grace timeout')
                    }
                    target.forceRelease()
                },
            })
        }
    }

    function handleServerMessage(raw: string) {
        let msg: any
        try {
            msg = JSON.parse(raw)
        } catch {
            console.warn('[core] ignoring invalid ws JSON')
            return
        }
        if (!msg || typeof msg !== 'object') return

        if (msg.type === 'pui') {
            handlePluginUiMessage(msg)
            return
        }
        if (msg.type === 'active-chat') {
            if (msg.target !== null && (typeof msg.target?.chaId !== 'string' || typeof msg.target?.chatId !== 'string')) return
            activeChat = msg.target
            refreshIdleChat()
            return
        }
        if (msg.type === 'sse-clients') {
            sseClientCount = typeof msg.count === 'number' && Number.isFinite(msg.count) && msg.count > 0
                ? Math.floor(msg.count)
                : 0
            return
        }
        if (msg.type === 'hello_ack') {
            console.info('[core] ws connected and authenticated')
            connected = true
            sseClientCount = typeof msg.sseClients === 'number' && Number.isFinite(msg.sseClients) && msg.sseClients > 0
                ? Math.floor(msg.sseClients)
                : 0
            if (msg.serverDisplay && !display) {
                display = createChatDisplay()
                setPluginUiDisplayLookup(async (target, input) => {
                    const pending = pendingDisplay
                    if (pending?.chatId === target.chatId && pending.outputs.has(target.messageId)) {
                        await pending.done
                    }
                    return display?.lookup(target, input) ?? null
                })
            }
            if (Array.isArray(msg.jobs)) {
                const known = new Set<string>(msg.jobs)
                for (const jobId of known) {
                    if (savedInputs.has(jobId)) sendEvent({ type: 'input-saved', jobId })
                    const result = finished.get(jobId)
                    if (result) sendEvent(result)
                    else if (running?.jobId === jobId) {
                        reportJob(jobId, 'started')
                        if (running.batchProgress) {
                            sendEvent({
                                type: 'batch-progress',
                                jobId,
                                progress: running.batchProgress,
                                failures: running.batchFailures ?? [],
                            })
                        }
                    }
                }
                for (const entry of [...queue]) {
                    if ((entry.kind === 'send' || entry.kind === 'batch') && !known.has(entry.jobId)) handleStop(entry.jobId)
                }
                if (running && !known.has(running.jobId)) handleStop(running.jobId)
            }
            void drainQueue()
            replayActiveRequestStatuses()
            const activePerms = getActiveCorePermissionRequests()
            if (activePerms.length > 0) {
                for (const req of activePerms) {
                    sendEvent({
                        type: 'permission-request',
                        key: req.key,
                        pluginName: req.pluginName,
                        permission: req.permission,
                    })
                }
            }
            return
        }
        if (msg.type === 'db-etag') {
            if (typeof msg.etag !== 'string') return
            const resync = requestRootDbResync(msg.etag)
            if (resync) {
                schedulePluginCheck()
                refreshIdleChat()
            }
            return
        }
        if (msg.type === 'core-alert-answer') {
            if (typeof msg.alertId === 'string') {
                pendingCoreAlerts.get(msg.alertId)?.(typeof msg.answer === 'string' ? msg.answer : '')
            }
            return
        }
        if (msg.type === 'idle-check') {
            // Nobody is using a client. The host reloads or stops this page if
            // nothing is still working here either and everything is saved.
            const idle = () => !running && queue.length === 0 && !draining && previewingChatId === null &&
                pluginReloadPromise === null && reloadingChats.size === 0 && !isPluginWorking()
            if (idle()) {
                void flushSaves().then((saved) => {
                    if (saved && idle()) sendEvent({ type: 'idle', sinceWorkMs: sincePluginWork() })
                }).catch(() => {})
            }
            return
        }
        if (msg.type === 'reload-page') {
            // Home refresh button or a long idle time. Only when idle, and after
            // pending saves. After a restore this page's data is outdated: at once,
            // and nothing of it may be saved.
            if (msg.discard === true) {
                location.reload()
                return
            }
            if (running || queue.length > 0) {
                return
            }
            void flushSaves().finally(() => {
                if (!running && queue.length === 0) location.reload()
            })
            return
        }
        if (msg.type === 'permission-state-changed') {
            invalidatePluginPermissionCache()
            schedulePluginCheck()
            return
        }
        if (msg.type === 'send') {
            const { jobId, chaId, chatId, text, mode } = msg
            const resolvedMode: SendMode = mode === undefined ? 'send' : mode
            if (
                resolvedMode !== 'send' &&
                resolvedMode !== 'reroll' &&
                resolvedMode !== 'continue' &&
                resolvedMode !== 'trigger' &&
                resolvedMode !== 'suggest'
            ) {
                return
            }
            const trigger = msg.trigger as TriggerRequest | undefined
            if (resolvedMode === 'trigger' && (!trigger || typeof trigger.key !== 'string' || !['button', 'form', 'manual'].includes(trigger.kind))) {
                return
            }
            if (
                typeof jobId !== 'string' ||
                typeof chaId !== 'string' ||
                typeof chatId !== 'string' ||
                (resolvedMode === 'send' && typeof text !== 'string')
            ) {
                return
            }
            queue.push({
                kind: 'send',
                jobId,
                chaId,
                chatId,
                text: resolvedMode === 'send' ? text : '',
                mode: resolvedMode,
                pluginSend: msg.pluginSend === true,
                ...(msg.continueInput === true ? { continueInput: true } : {}),
                ...(typeof msg.resumeReply === 'string' ? { resumeReply: msg.resumeReply } : {}),
                ...(resolvedMode === 'trigger' ? { trigger } : {}),
            })
            void drainQueue()
            return
        }
        if (msg.type === 'batch') {
            const { jobId, chaId, chatId, kind, clearMode, items, fileName, content } = msg
            if (
                typeof jobId !== 'string' ||
                typeof chaId !== 'string' ||
                typeof chatId !== 'string' ||
                (kind !== 'po' && kind !== 'multisend')
            ) {
                return
            }
            if (kind === 'multisend' && (!Array.isArray(items) || items.some((x) => typeof x !== 'string'))) {
                return
            }
            if (kind === 'po' && typeof content !== 'string') {
                return
            }
            queue.push({
                kind: 'batch',
                jobId,
                chaId,
                chatId,
                batchKind: kind,
                ...(kind === 'multisend' ? { clearMode: clearMode === true, items } : {}),
                ...(kind === 'po' ? { fileName: typeof fileName === 'string' ? fileName : 'file.po', content } : {}),
            })
            void drainQueue()
            return
        }
        if (msg.type === 'preview') {
            const { requestId, chaId, chatId, text } = msg
            if (
                typeof requestId !== 'string' ||
                typeof chaId !== 'string' ||
                typeof chatId !== 'string' ||
                (text !== undefined && typeof text !== 'string')
            ) {
                return
            }
            queue.push({
                kind: 'preview',
                ...(msg.messagesOnly === true ? { messagesOnly: true } : {}),
                ...(typeof msg.translateReverse === 'boolean' ? { translateReverse: msg.translateReverse } : {}),
                ...(msg.bodyTranslation ? { bodyTranslation: msg.bodyTranslation } : {}),
                requestId,
                chaId,
                chatId,
                ...(typeof text === 'string' ? { text } : {}),
            })
            void drainQueue()
            return
        }
        if (msg.type === 'chat-edit') {
            const { requestId, chaId, chatId, ops } = msg
            if (typeof requestId !== 'string' || typeof chaId !== 'string' || typeof chatId !== 'string' || !Array.isArray(ops)) return
            void applyClientChatEdit(chaId, chatId, ops).then(
                () => sendEvent({ type: 'preview-result', requestId, ok: true }),
                (err) => {
                    sendEvent({ type: 'preview-result', requestId, ok: false, error: errorToString(err) })
                },
            )
            return
        }
        if (msg.type === 'cancel-preview' && typeof msg.requestId === 'string') {
            const idx = queue.findIndex(q => q.kind === 'preview' && q.requestId === msg.requestId)
            if (idx >= 0) queue.splice(idx, 1)
            if (activePreview?.requestId === msg.requestId) activePreview.controller.abort()
            return
        }
        if (msg.type === 'stop') {
            if (typeof msg.jobId === 'string') {
                handleStop(msg.jobId)
            }
            return
        }
        if (msg.type === 'db-patch' || msg.type === 'asset-manifest') {
            enqueueRemoteDbEvent(msg)
            // Start installed/updated plugins as soon as the patch arrives.
            // Busy cores defer this check until the current job finishes.
            const pluginsChanged = msg.type === 'db-patch' && Array.isArray(msg.patch)
                && msg.patch.some((op: { path?: string }) => typeof op?.path === 'string' && /^\/plugins(?:\/|$)/.test(op.path))
            schedulePluginCheck(pluginsChanged)
            if (msg.type === 'db-patch') refreshIdleChat()
            return
        }
        if (msg.type === 'plugin-storage') {
            if (msg.origin === 'core') return
            const keys = (Array.isArray(msg.keys) ? msg.keys : []).map(keyFromKvKey).filter((k): k is string => k !== null)
            if (keys.length === 0) return
            const reload = needsCorePluginReload(keys)
            if (reload) pluginStorageChanged = true
            storageInvalidation = storageInvalidation.then(() => invalidatePluginStorageKeys(keys))
                .catch((err) => {
                    console.error('[core] plugin storage invalidation failed', err)
                    pluginStorageChanged = true
                    schedulePluginCheck()
                })
            if (reload) schedulePluginCheck()
            return
        }
        if (msg.type === 'chat-updated') {
            if (msg.origin === 'core') return
            const { chaId, chatId } = msg
            if (typeof chaId !== 'string' || typeof chatId !== 'string') return
            const isBusy =
                running?.chatId === chatId ||
                previewingChatId === chatId ||
                queue.some((j) => j.chatId === chatId)
            if (isBusy) {
                return
            }
            const found = findHydratedChat(chaId, chatId)
            if (!found) {
                if (activeChat?.chaId === chaId && activeChat.chatId === chatId) refreshIdleChat()
                return
            }
            const reloadPromise: Promise<void> = reloadChatFromServer(found.char.chats, found.chatIdx, chaId)
                .then((reloaded) => {
                })
                .catch((err) => {
                })
                .finally(() => {
                    if (reloadingChats.get(chatId) === reloadPromise) {
                        reloadingChats.delete(chatId)
                    }
                })
            reloadingChats.set(chatId, reloadPromise)
        }
    }

    function scheduleReconnect() {
        if (disposed || reconnectTimer !== null) return
        reconnectTimer = setTimeout(() => {
            reconnectTimer = null
            connect()
        }, RECONNECT_DELAY_MS)
    }

    function connect() {
        if (disposed) return
        const proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
        const wsUrl = `${proto}//${window.location.host}/api/core/ws`
        const socket = new WebSocket(wsUrl)
        ws = socket

        socket.addEventListener('open', () => {
            const jobs = [...finished.keys()]
            if (running) jobs.push(running.jobId)
            for (const entry of queue) if (entry.kind === 'send' || entry.kind === 'batch') jobs.push(entry.jobId)
            socket.send(JSON.stringify({ type: 'hello', key: coreKey, page: corePage, jobs }))
        })

        socket.addEventListener('message', (ev) => {
            if (typeof ev.data === 'string') {
                handleServerMessage(ev.data)
            }
        })

        socket.addEventListener('close', (ev) => {
            if (ws === socket) {
                ws = null
                connected = false
                sseClientCount = 0
                if (display) handlePluginUiMessage({ op: 'phone-gone' })
                for (const resolve of pendingCoreAlerts.values()) resolve('')
            }
            console.warn(`[core] ws closed (code=${ev.code}, reason=${ev.reason || 'none'}), reconnecting in ${RECONNECT_DELAY_MS}ms`)
            scheduleReconnect()
        })

        socket.addEventListener('error', (err) => {
            console.error('[core] ws error:', err)
        })
    }

    connect()

    return {
        relayAlert(alert: { type: string; msg: string }): Promise<string> | null {
            const job = running
            if (!ws || ws.readyState !== WebSocket.OPEN) return null
            // Outside a reply only what waits for an answer is asked, while someone is there to answer.
            if (!job && (sseClientCount <= 0 || alert.type === 'normal' || alert.type === 'error')) return null
            if (!RELAYED_ALERT_TYPES.has(alert.type)) return null
            // A send that fails right after reports this error itself. One that
            // goes on (a script's error) shows it now, as the original does.
            if (job && alert.type === 'error' && !job.trigger) {
                if (job.reported) return null
                job.alertErrors ??= new Map()
                job.alertErrors.set(alert, false)
                clearTimeout(job.alertErrorTimer)
                job.alertErrorTimer = setTimeout(() => showAlertErrors(job), ALERT_ERROR_DELAY_MS)
                return null
            }
            const alertId = v4()
            if (alert.type === 'normal' || alert.type === 'error') {
                // Shown on the phone; nothing waits for it here.
                sendEvent({ type: 'core-alert', alertId, alert, wait: false })
                return null
            }
            return new Promise<string>((resolve) => {
                const signal = job?.abortController.signal
                const done = (answer: string) => {
                    pendingCoreAlerts.delete(alertId)
                    signal?.removeEventListener('abort', onAbort)
                    resolve(answer)
                }
                const onAbort = () => {
                    sendEvent({ type: 'core-alert-resolved', alertId })
                    done('')
                }
                signal?.addEventListener('abort', onAbort)
                pendingCoreAlerts.set(alertId, done)
                sendEvent({ type: 'core-alert', alertId, alert, wait: true })
            })
        },
        onAlert(type: string, msg: string) {
            if (running && type === 'error' && msg) {
                capturedAlertError = msg
            }
            if (previewingChatId !== null && type === 'error' && msg) {
                capturedPreviewAlertError = msg
            }
        },
        stop() {
            disposed = true
            connected = false
            sseClientCount = 0
            setCoreTtsHandlers(null, null)
            unsubRequestStatuses()
            for (const timer of statusCleanupTimers.values()) clearTimeout(timer)
            statusCleanupTimers.clear()
            relayedStatuses.clear()
            coreCleanedStatusIds.clear()
            unsubReloadStores.forEach((unsub) => unsub())
            if (reconnectTimer !== null) {
                clearTimeout(reconnectTimer)
                reconnectTimer = null
            }
            if (pluginCheckTimer !== null) {
                clearTimeout(pluginCheckTimer)
                pluginCheckTimer = null
            }
            pluginCheckDeferred = false
            reloadingChats.clear()
            display?.dispose()
            if (display) setPluginUiDisplayLookup(null)
            setCoreChatSaveBlocker(null)
            setCorePermissionRelay(null)
            setPluginUiSender(null)
            ws?.close()
            ws = null
        },
    }
}
