import { invalidateKeys as invalidatePluginStorageKeys, keyFromKvKey } from '../plugins/pluginStorageStore'
import { language } from '../../lang'
import { get, writable } from 'svelte/store'
import { getDatabase } from '../storage/database.svelte'
import type { OpenAIChat } from '../process/index.svelte'
import {
    isHydrating,
    reloadChatFromServer,
    setChatHydratedHandler,
    setCoreBlockedEditHandler,
    setCoreChatSaveBlocker,
} from '../storage/chatStorage'
import { createChatEditBaseline, diffChatEdits, type ChatEditBaseline } from './chatEdits'
import { applyPendingRemoteDbEvents, downloadFile, enqueueRemoteDbEvent, flushSaves, forageStorage, isSessionDeactivated } from '../globalApi.svelte'
import { notifyError, notifyInfo, waitAlert } from '../alert'
import { alertStore, CharEmotion, chatDeselected, claimLoadingOverlay, loadedStore, ReloadGUIPointer, selectedCharID } from '../stores.svelte'
import { updateColorScheme, updateTextThemeAndCSS } from '../gui/colorscheme'
import { isCoreRuntime } from './coreFlag'
import { isNodeServer } from '../platform'
import { applyStreamEvent } from './streamText'
import { notifyGenerationComplete, playNotificationSound } from '../notificationSound'
import { sanitizeCoreEmotionState, type CoreEmotionState, type EmotionTuple } from './coreEmotion'
import {
    isDeviceSynthesisTTSMode,
    playDeviceSynthesizedTTS,
    playSynthesizedAudio,
} from '../process/tts'
import {
    applyRemoteRequestStatus,
    clearRemoteRequestStatuses,
    clearRemoteRequestStatusesForChat,
    reconcileRemoteRequestStatuses,
    removeRemoteRequestStatus,
    sanitizeRequestStatusSnapshot,
} from '../status/requestStatus'

export type CoreSendMode = 'send' | 'reroll' | 'continue' | 'suggest' | 'batch'

export type CoreBatchKind = 'po' | 'multisend'
export type CoreBatchStage = 'input' | 'generate' | 'postprocess' | 'save'
export type CoreBatchState = 'queued' | 'started' | 'done' | 'error' | 'aborted'

export interface CoreBatchProgress {
    total: number
    completed: number
    succeeded: number
    failed: number
    skipped: number
    currentIndex?: number
    currentStage?: CoreBatchStage
}

export interface CoreBatchFailure {
    index: number
    stage: CoreBatchStage
    error: string
}

export interface CoreBatchArtifact {
    artifactId: string
    fileName: string
    bytes: number
    translatedCount: number
    totalCount: number
    partial: boolean
    createdAt: number
}

export interface CoreBatchInfo {
    jobId: string
    chaId: string
    chatId: string
    batchKind: CoreBatchKind
    state: CoreBatchState
    startedAt: number
    updatedAt: number
    endedAt?: number
    fileName?: string
    clearMode?: boolean
    error?: string
    progress: CoreBatchProgress
    failures: CoreBatchFailure[]
    artifact?: CoreBatchArtifact
}

export type CoreBatchRequest =
    | { kind: 'multisend'; chaId: string; chatId: string; clearMode: boolean; items: string[]; submissionId?: string }
    | { kind: 'po'; chaId: string; chatId: string; fileName: string; content: string }

// A chat's button or form, run in the core instead of on this device.
export interface CoreTriggerRequest {
    kind: 'button' | 'form' | 'manual'
    key: string
    triggerId?: string
    data?: Record<string, unknown>
}

export interface CoreJobInfo {
    jobId: string
    chaId: string
    chatId: string
    state: 'queued' | 'started'
    mode?: CoreSendMode
    manualTrigger?: boolean
    // sendChat stage in the core (1 prompt, 2 memory, 3 request, 4 post-process)
    stage?: number
    revision?: string
}

function parseStage(value: unknown): number | undefined {
    return Number.isInteger(value) && (value as number) >= 1 && (value as number) <= 4 ? value as number : undefined
}

const STATUS_POLL_INTERVAL_MS = 30_000
const USE_REPORT_INTERVAL_MS = 5 * 60_000
const USE_EVENTS = ['pointerdown', 'keydown', 'wheel'] as const
const SSE_RECONNECT_DELAY_MS = 3_000
const SSE_STALE_AFTER_MS = 20_000
// The server writes a heartbeat every 20 s, so this long means two were missed.
const SSE_DEAD_AFTER_MS = 45_000
// A send or stop is broadcast at once, so silence after it means a dead connection.
const SSE_REPLY_WITHIN_MS = 3_000
const TEMP_STREAM_PREFIX = '__core_stream__'
// The next delta and a chat loaded after the last delta both need this snapshot.
const streamTexts = new Map<string, {
    chaId: string, chatId: string, text: string, separateContinuation: boolean, continuesInput: boolean, complete: boolean
    saved?: boolean
}>()

export const coreConnected = writable<boolean>(false)
export const coreEnabled = writable<boolean>(false)
export const coreJobs = writable<Map<string, CoreJobInfo>>(new Map())

// Keep recent acknowledgments across a composer remount or a slow draft read.
export const savedDraftIds = writable<ReadonlySet<string>>(new Set())
function acknowledgeDraft(id: unknown) {
    if (typeof id !== 'string' || !id || get(savedDraftIds).has(id)) return
    const next = new Set(get(savedDraftIds))
    next.add(id)
    if (next.size > 100) next.delete(next.values().next().value!)
    savedDraftIds.set(next)
}
export const coreBatches = writable<Map<string, CoreBatchInfo>>(new Map())

function parseBatchStage(value: unknown): CoreBatchStage | undefined {
    if (value === 'input' || value === 'generate' || value === 'postprocess' || value === 'save') {
        return value
    }
    return undefined
}

function sanitizeCoreBatchInfo(raw: unknown): CoreBatchInfo | null {
    if (!raw || typeof raw !== 'object') return null
    const r = raw as Record<string, any>
    if (typeof r.jobId !== 'string' || !r.jobId || typeof r.chaId !== 'string' || !r.chaId || typeof r.chatId !== 'string' || !r.chatId) {
        return null
    }
    if (r.batchKind !== 'po' && r.batchKind !== 'multisend') return null
    if (r.state !== 'queued' && r.state !== 'started' && r.state !== 'done' && r.state !== 'error' && r.state !== 'aborted') {
        return null
    }
    const p = r.progress && typeof r.progress === 'object' ? r.progress : {}
    const nonNegInt = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) && v >= 0 ? Math.floor(v) : 0)
    const progress: CoreBatchProgress = {
        total: nonNegInt(p.total),
        completed: nonNegInt(p.completed),
        succeeded: nonNegInt(p.succeeded),
        failed: nonNegInt(p.failed),
        skipped: nonNegInt(p.skipped),
    }
    if (typeof p.currentIndex === 'number' && Number.isInteger(p.currentIndex) && p.currentIndex >= 1) {
        progress.currentIndex = p.currentIndex
    }
    const stage = parseBatchStage(p.currentStage)
    if (stage) progress.currentStage = stage

    const failures: CoreBatchFailure[] = []
    if (Array.isArray(r.failures)) {
        for (const f of r.failures) {
            if (!f || typeof f !== 'object') continue
            const fStage = parseBatchStage(f.stage)
            if (typeof f.index === 'number' && Number.isInteger(f.index) && f.index >= 1 && fStage && typeof f.error === 'string' && f.error) {
                failures.push({ index: f.index, stage: fStage, error: f.error })
            }
        }
    }

    let artifact: CoreBatchArtifact | undefined
    if (r.artifact && typeof r.artifact === 'object' && typeof r.artifact.artifactId === 'string' && r.artifact.artifactId) {
        artifact = {
            artifactId: r.artifact.artifactId,
            fileName: typeof r.artifact.fileName === 'string' && r.artifact.fileName ? r.artifact.fileName : 'translated.po',
            bytes: nonNegInt(r.artifact.bytes),
            translatedCount: nonNegInt(r.artifact.translatedCount),
            totalCount: nonNegInt(r.artifact.totalCount),
            partial: r.artifact.partial === true,
            createdAt: typeof r.artifact.createdAt === 'number' && Number.isFinite(r.artifact.createdAt) ? r.artifact.createdAt : Date.now(),
        }
    }

    const startedAt = typeof r.startedAt === 'number' && Number.isFinite(r.startedAt) ? r.startedAt : Date.now()
    const updatedAt = typeof r.updatedAt === 'number' && Number.isFinite(r.updatedAt) ? r.updatedAt : startedAt
    const info: CoreBatchInfo = {
        jobId: r.jobId,
        chaId: r.chaId,
        chatId: r.chatId,
        batchKind: r.batchKind,
        state: r.state,
        startedAt,
        updatedAt,
        progress,
        failures,
    }
    if (typeof r.endedAt === 'number' && Number.isFinite(r.endedAt)) info.endedAt = r.endedAt
    if (typeof r.fileName === 'string' && r.fileName) info.fileName = r.fileName
    if (r.clearMode === true) info.clearMode = true
    if (typeof r.error === 'string' && r.error) info.error = r.error
    if (artifact) info.artifact = artifact
    return info
}

function isTerminalBatchState(state: CoreBatchState): boolean {
    return state === 'done' || state === 'error' || state === 'aborted'
}

function upsertCoreBatch(raw: unknown): CoreBatchInfo | null {
    const info = sanitizeCoreBatchInfo(raw)
    if (!info) return null
    coreBatches.update((m) => {
        const prev = m.get(info.jobId)
        if (prev) {
            if (isTerminalBatchState(prev.state) && !isTerminalBatchState(info.state)) {
                return m
            }
            if (prev.updatedAt > info.updatedAt && prev.state === info.state) {
                return m
            }
        }
        const next = new Map(m)
        next.set(info.jobId, info)
        return next
    })
    return info
}

function reconcileBatchesFromStatus(serverBatches: unknown[]): void {
    const incoming = new Map<string, CoreBatchInfo>()
    for (const raw of serverBatches) {
        const info = sanitizeCoreBatchInfo(raw)
        if (info) incoming.set(info.jobId, info)
    }
    coreBatches.update((prevMap) => {
        const next = new Map<string, CoreBatchInfo>()
        for (const [jobId, info] of incoming) {
            const prev = prevMap.get(jobId)
            if (prev && ((isTerminalBatchState(prev.state) && !isTerminalBatchState(info.state)) || (prev.updatedAt > info.updatedAt && prev.state === info.state))) {
                next.set(jobId, prev)
            } else {
                next.set(jobId, info)
            }
        }
        return next
    })
}

const syncingChatIds = new Set<string>()
const retryChats = new Map<string, string>()
const chatRevisions = new Map<string, string>()
// A status response can see the result before the POST tells us which job
// we submitted. Defer unrelated history until its ID is actually observed.
const terminalJobs = new Map<string, { error?: string } | null>()
const notifiedCompletionJobIds = new Set<string>()
const serverFailedTranslationIds = new Set<string>()
const MAX_SERVER_FAILED_TRANSLATION_IDS = 100
const syncedEmotions = new Map<string, CoreEmotionState>()
const MAX_SYNCED_EMOTIONS = 200
const appliedEmotionRoomByChar = new Map<string, string>()
const playedTtsEventIds = new Set<string>()
const MAX_PLAYED_TTS_EVENTS = 100
let unsubSelectedCharForEmotion: (() => void) | null = null

function recordServerFailedTranslations(ids: unknown): void {
    if (!Array.isArray(ids)) return
    for (const raw of ids) {
        if (typeof raw !== 'string') continue
        const id = raw.trim()
        if (!id) continue
        serverFailedTranslationIds.delete(id)
        serverFailedTranslationIds.add(id)
        while (serverFailedTranslationIds.size > MAX_SERVER_FAILED_TRANSLATION_IDS) {
            const oldest = serverFailedTranslationIds.keys().next().value
            if (oldest === undefined) break
            serverFailedTranslationIds.delete(oldest)
        }
    }
}

export function isServerTranslationFailed(messageId: string | undefined): boolean {
    return typeof messageId === 'string' && messageId.length > 0 && serverFailedTranslationIds.has(messageId)
}

export function clearServerTranslationFailed(messageId: string | undefined): void {
    if (typeof messageId === 'string' && messageId.length > 0) {
        serverFailedTranslationIds.delete(messageId)
    }
}

function emotionRoomKey(chaId: string, chatId: string): string {
    return `${chaId}\0${chatId}`
}

function emotionHistoriesEqual(a: EmotionTuple[] | undefined, b: EmotionTuple[] | undefined): boolean {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
        if (a[i][0] !== b[i][0] || a[i][1] !== b[i][1] || a[i][2] !== b[i][2]) {
            return false
        }
    }
    return true
}

export function syncActiveChatEmotion(): void {
    if (isCoreRuntime()) return
    const db = getDatabase()
    const charIdx = get(selectedCharID)
    if (!db || typeof charIdx !== 'number' || charIdx < 0) return
    const char = db.characters?.[charIdx]
    if (!char || !char.chaId) return
    const activeChat = char.chats?.[char.chatPage]
    const chatId = activeChat?.id
    if (!chatId) return

    const roomKey = emotionRoomKey(char.chaId, chatId)
    const entry = syncedEmotions.get(roomKey)
    const validForChar =
        !!entry &&
        entry.chaId === char.chaId &&
        entry.chatId === chatId &&
        (char.viewScreen === 'emotion' || char.viewScreen === 'imggen') &&
        entry.viewScreen === char.viewScreen

    const currentMap = get(CharEmotion)
    const currentHistory = currentMap[char.chaId]

    if (!validForChar) {
        const appliedRoom = appliedEmotionRoomByChar.get(char.chaId)
        if (appliedRoom && appliedRoom !== roomKey && currentHistory) {
            appliedEmotionRoomByChar.delete(char.chaId)
            CharEmotion.update((m) => {
                if (!(char.chaId in m)) return m
                const next = { ...m }
                delete next[char.chaId]
                return next
            })
        }
        return
    }

    if (emotionHistoriesEqual(currentHistory, entry.history) && appliedEmotionRoomByChar.get(char.chaId) === roomKey) {
        return
    }

    appliedEmotionRoomByChar.set(char.chaId, roomKey)
    const clonedHistory: EmotionTuple[] = entry.history.map(([l, a, t]) => [l, a, t])
    CharEmotion.update((m) => ({
        ...m,
        [char.chaId]: clonedHistory,
    }))
}

function applySyncedEmotionEvent(raw: unknown): void {
    const entry = sanitizeCoreEmotionState(raw)
    if (!entry) return
    const key = emotionRoomKey(entry.chaId, entry.chatId)
    const existing = syncedEmotions.get(key)
    if (existing && entry.seq <= existing.seq) {
        return
    }
    syncedEmotions.delete(key)
    syncedEmotions.set(key, entry)
    while (syncedEmotions.size > MAX_SYNCED_EMOTIONS) {
        const oldest = syncedEmotions.keys().next().value
        if (oldest === undefined) break
        syncedEmotions.delete(oldest)
    }
    syncActiveChatEmotion()
}

function isTabSessionDeactivated(): boolean {
    return sessionDeactivated || (typeof isSessionDeactivated === 'function' && isSessionDeactivated())
}

function resolveActiveLiveTtsCharacter(chaId: string, chatId: string, ttsMode: string, asked: boolean) {
    if (isCoreRuntime() || !started || isTabSessionDeactivated()) return null
    const db = getDatabase()
    if (!db?.ttsAutoSpeech && !asked) return null
    if (chatDeselected && get(chatDeselected)) return null
    const charIdx = get(selectedCharID)
    if (typeof charIdx !== 'number' || charIdx < 0) return null
    const char = db.characters?.[charIdx]
    if (!char || char.chaId !== chaId) return null
    const activeChat = char.chats?.[char.chatPage]
    if (!activeChat || activeChat.id !== chatId) return null
    if (!char.ttsMode || char.ttsMode === 'none' || char.ttsMode !== ttsMode) return null
    return char
}

async function handleLiveTtsEvent(event: any): Promise<void> {
    if (isCoreRuntime()) return
    const id = typeof event?.id === 'string' ? event.id.trim() : ''
    const chaId = typeof event?.chaId === 'string' ? event.chaId.trim() : ''
    const chatId = typeof event?.chatId === 'string' ? event.chatId.trim() : ''
    const eventTtsMode = typeof event?.ttsMode === 'string' ? event.ttsMode.trim() : ''
    if (!id || !chaId || !chatId || !eventTtsMode) return

    // "/speak" of a script is heard with automatic reading off, too.
    const asked = event.asked === true
    const char = resolveActiveLiveTtsCharacter(chaId, chatId, eventTtsMode, asked)
    if (!char) return
    // Downloads, decoding and local synthesis can outlive the receiving tab
    // session. Recheck at playback time, even after returning to the same room.
    const stream = sseAbort
    const canPlay = () => !!stream && stream === sseAbort && !stream.signal.aborted &&
        !!resolveActiveLiveTtsCharacter(chaId, chatId, eventTtsMode, asked)

    if (playedTtsEventIds.has(id)) return
    playedTtsEventIds.add(id)
    while (playedTtsEventIds.size > MAX_PLAYED_TTS_EVENTS) {
        const oldest = playedTtsEventIds.keys().next().value
        if (oldest === undefined) break
        playedTtsEventIds.delete(oldest)
    }

    try {
        if (event.kind === 'device') {
            if (!isDeviceSynthesisTTSMode(eventTtsMode)) return
            const text = typeof event.text === 'string' ? event.text.trim() : ''
            if (!text) return
            const voice = typeof event.voice === 'string' && event.voice.trim() ? event.voice.trim() : undefined
            await playDeviceSynthesizedTTS(char, eventTtsMode, text, voice, canPlay)
            return
        }
        if (event.kind === 'audio') {
            if (isDeviceSynthesisTTSMode(eventTtsMode)) return
            const audioUrl = typeof event.audioUrl === 'string' ? event.audioUrl.trim() : ''
            if (!audioUrl.startsWith('/api/core/tts/')) return
            const headers = await buildAuthHeaders()
            if (!canPlay()) return
            const res = await fetch(audioUrl, {
                method: 'GET',
                headers,
                credentials: 'same-origin',
            })
            if (!canPlay()) return
            if (!res.ok) {
                notifyError(`TTS playback failed (HTTP ${res.status})`)
                return
            }
            const audio = await res.arrayBuffer()
            if (!canPlay()) return
            const mimeType = typeof event.mimeType === 'string' && event.mimeType
                ? event.mimeType
                : (res.headers.get('content-type') || 'audio/mpeg')
            const volume = typeof event.volume === 'number' && Number.isFinite(event.volume) && event.volume >= 0
                ? event.volume
                : undefined
            await playSynthesizedAudio(audio, mimeType, volume, canPlay)
        }
    } catch (err) {
        if (!canPlay()) return
        notifyError(`TTS playback error: ${err instanceof Error ? err.message : String(err)}`)
    }
}
let statusVersion = 0
// Request-status SSE events track their own sequence so a slow /api/core/status
// poll cannot overwrite newer SSE progress or terminal updates without
// bumping statusVersion and cancelling normal job reconciliation.
let requestStatusSeq = 0
let sseClearedStatusSeq = 0
const sseTouchedStatusSeq = new Map<string, number>()
const MAX_SSE_TOUCHED_STATUSES = 256

function touchSseRequestStatus(id: string): void {
    const seq = ++requestStatusSeq
    sseTouchedStatusSeq.delete(id)
    sseTouchedStatusSeq.set(id, seq)
    while (sseTouchedStatusSeq.size > MAX_SSE_TOUCHED_STATUSES) {
        const oldest = sseTouchedStatusSeq.keys().next().value
        if (oldest === undefined) break
        sseTouchedStatusSeq.delete(oldest)
    }
}
let hasChatBaseline = false
const OBSERVED_JOB_KEY = 'pocketrisu:observed-core-jobs'
const deferredErrors = new Map<string, string>()

// Only IDs, never prompt text. A newly opened page should report failures
// from its previous visit, not every historical failure on the server.
function readObservedJobs(): Set<string> {
    try {
        const ids = JSON.parse(localStorage.getItem(OBSERVED_JOB_KEY) ?? '[]')
        if (Array.isArray(ids)) return new Set(ids.filter(id => typeof id === 'string'))
    } catch (err) {
        console.warn('[coreClient] could not read pending job ids', err)
    }
    return new Set()
}

function rememberJobs() {
    try {
        const ids = Array.from(get(coreJobs).values(), job => job.jobId)
        ids.push(...deferredErrors.keys())
        if (ids.length) localStorage.setItem(OBSERVED_JOB_KEY, JSON.stringify(ids))
        else localStorage.removeItem(OBSERVED_JOB_KEY)
    } catch (err) {
        console.warn('[coreClient] could not remember pending job ids', err)
    }
}

// The server's reasons for a request that ended with its Chromium.
const INTERRUPTED_ERRORS = new Set(['Core restarted', 'Core disconnected', 'Server restarted'])
let shownOutage: string | null = null

function showOutage(state: unknown) {
    const texts: Record<string, string> = {
        exited: language.coreOutageExited,
        unresponsive: language.coreOutageUnresponsive,
        failing: language.coreOutageFailing,
        recovered: language.coreOutageRecovered,
        resuming: language.coreReplyResuming,
    }
    if (typeof state !== 'string' || !texts[state]) return
    // A reconnect repeats the current state.
    if (state !== 'resuming') {
        if (shownOutage === state) return
        shownOutage = state === 'recovered' ? null : state
        void pollCoreStatus()
    }
    if (state === 'recovered' || state === 'resuming') notifyInfo(texts[state])
    else notifyError(texts[state])
}

function reportJobFailure(jobId: string, error: string) {
    if (INTERRUPTED_ERRORS.has(error)) error = language.coreReplyInterrupted
    if (document.visibilityState === 'hidden') {
        // A background tab may still receive SSE but its toast expires unseen.
        deferredErrors.set(jobId, error)
        return
    }
    notifyError(error)
}

const pendingSendChatIds = new Set<string>()
const handlingPermissionKeys = new Set<string>()
const resolvedPermissionKeys = new Set<string>()
// A reroll hides the old reply on this page at once (like the original app);
// the real trim happens only on the core's copy. The trimmed chat must never be
// saved from here, so it stays save-blocked until the next server reload.
// A reload while the job runs can bring the old reply back, so the IDs of what
// each job hid are kept: only those are hidden again, never the new reply.
const trimmedRerollJobs = new Map<string, Set<string>>()
const rerollTrimsAfterSync = new Set<string>()
const rerollTrimmedChatIds = new Set<string>()

// ---- edits made here while the core works on the chat ----
// This page does not save such a chat, so the user's changes are sent to the
// core, which applies them to the chat it holds (like the original app, where
// an edit during generation lands in the same message array).
const editBaselines = new Map<string, { chaId: string, base: ChatEditBaseline }>()
const removedByPreview = new WeakSet<object>()
const streamedTexts = new WeakSet<object>()
const editFlushes = new Map<string, Promise<void>>()
const editTimers = new Map<string, { timer: ReturnType<typeof setTimeout>, firstAt: number }>()
const EDIT_FLUSH_DELAY_MS = 800
const EDIT_FLUSH_MAX_DELAY_MS = 3000
let editFailureNotified = false

export function isCoreWorkingOn(chatId: string): boolean {
    return get(coreJobs).has(chatId) || pendingSendChatIds.has(chatId)
}

const isStreamPreview = (m: any) => typeof m?.chatId === 'string' && m.chatId.startsWith(TEMP_STREAM_PREFIX)

function resetEditBaseline(chaId: string, chatId: string): void {
    const found = findLoadedChat(chaId, chatId)
    if (!found || !isCoreWorkingOn(chatId)) {
        editBaselines.delete(chatId)
        return
    }
    editBaselines.set(chatId, {
        chaId,
        base: createChatEditBaseline(found.chat, isStreamPreview),
    })
}

function ensureEditBaseline(chaId: string, chatId: string): boolean {
    const found = findLoadedChat(chaId, chatId)
    const entry = editBaselines.get(chatId)
    if (!found || entry?.base.chat === found.chat) return false
    resetEditBaseline(chaId, chatId)
    return true
}

function noteBlockedEdit(chaId: string, chatId: string): void {
    const found = findLoadedChat(chaId, chatId)
    const entry = editBaselines.get(chatId)
    // A chat loaded or reloaded meanwhile starts a new baseline.
    if (!found || !entry || entry.base.chat !== found.chat) {
        if (isCoreWorkingOn(chatId)) resetEditBaseline(chaId, chatId)
        return
    }
    const now = Date.now()
    const pending = editTimers.get(chatId)
    if (pending) {
        clearTimeout(pending.timer)
        if (now - pending.firstAt >= EDIT_FLUSH_MAX_DELAY_MS) {
            editTimers.delete(chatId)
            void flushChatEdits(chatId)
            return
        }
    }
    const firstAt = pending?.firstAt ?? now
    editTimers.set(chatId, {
        firstAt,
        timer: setTimeout(() => {
            editTimers.delete(chatId)
            void flushChatEdits(chatId)
        }, EDIT_FLUSH_DELAY_MS),
    })
}

/** Sends the user's unsent changes of a chat the core is working on. */
function flushChatEdits(chatId: string, keepalive = false): Promise<void> {
    const timer = editTimers.get(chatId)
    if (timer) {
        clearTimeout(timer.timer)
        editTimers.delete(chatId)
    }
    const run = (editFlushes.get(chatId) ?? Promise.resolve()).then(async () => {
        const entry = editBaselines.get(chatId)
        if (!entry) return
        const found = findLoadedChat(entry.chaId, chatId)
        if (!found || found.chat !== entry.base.chat) return
        const { ops, next } = diffChatEdits(entry.base, found.chat, { removedByApp: removedByPreview, streamedText: streamedTexts, skip: isStreamPreview })
        if (!ops.length) {
            entry.base = next
            return
        }
        const body = JSON.stringify({ chaId: entry.chaId, chatId, ops })
        try {
            const res = await fetch('/api/core/chat-edit', {
                method: 'POST',
                headers: await buildAuthHeaders({ 'Content-Type': 'application/json' }),
                credentials: 'same-origin',
                body,
                keepalive: keepalive && body.length < 60_000,
            })
            if (!res.ok) {
                const data = await res.json().catch(() => ({}))
                throw new Error(data?.error || `HTTP ${res.status}`)
            }
            if (editBaselines.get(chatId) === entry) entry.base = next
            editFailureNotified = false
        } catch (err) {
            // The baseline stays, so the next change sends these again.
            if (!editFailureNotified) {
                editFailureNotified = true
                notifyError(language.coreChatEditFailed)
            }
        }
    })
    editFlushes.set(chatId, run)
    void run.finally(() => {
        if (editFlushes.get(chatId) === run) editFlushes.delete(chatId)
    })
    return run
}

let started = false
let initialStatusChecked = false
let statusPollInFlight: Promise<boolean> | null = null
let statusTimer: ReturnType<typeof setInterval> | null = null
let sseAbort: AbortController | null = null
let sseReconnectTimer: ReturnType<typeof setTimeout> | null = null
let sseActive = false
let lastSseActivityAt = 0
let visibilityHandler: (() => void) | null = null
let sessionDeactivated = false
let sessionDeactivatedHandler: (() => void) | null = null

function parseSendMode(value: unknown): CoreSendMode | undefined {
    if (value === 'send' || value === 'reroll' || value === 'continue' || value === 'suggest' || value === 'batch') {
        return value
    }
    return undefined
}

export function isServerCoreEnabled(): boolean {
    return get(coreConnected)
}

export async function ensureCoreConnected(): Promise<boolean> {
    if (get(coreConnected)) return true
    if (statusPollInFlight) {
        return await statusPollInFlight
    }
    if (!initialStatusChecked) {
        return await pollCoreStatus()
    }
    return false
}

/** Why the core is not connected, as far as the server knows. */
export async function coreUnavailableText(): Promise<string> {
    try {
        const response = await fetch('/api/core/status', {
            headers: await buildAuthHeaders(), credentials: 'same-origin', cache: 'no-store',
        })
        const launcher = response.ok ? (await response.json())?.launcher : null
        if (launcher?.state === 'downloading-browser') {
            return language.coreBrowserDownloading.replace('{{percent}}', String(launcher.browserPercent ?? 0))
        }
        if (launcher?.state === 'no-browser') return language.coreNoBrowser
    } catch { /* the plain message below */ }
    return language.coreUnavailable
}

export function useServerTriggers(): boolean {
    return isNodeServer || isServerCoreEnabled()
}

type SubmittedDraft = { submissionId: string; ready: Promise<void> }

export async function sendTrigger(chaId: string, chatId: string | undefined, trigger: CoreTriggerRequest,
    options?: { draft?: SubmittedDraft; waitForResult?: boolean }) {
    if (!chatId) throw new Error(language.errors.chatLoadFailed)
    if (!await ensureCoreConnected()) throw new Error(await coreUnavailableText())
    return send(chaId, chatId, '', 'trigger', trigger, options?.draft, options?.waitForResult)
}

export async function sendSuggest(chaId: string, chatId: string | undefined) {
    if (!chatId) throw new Error(language.errors.chatLoadFailed)
    if (!await ensureCoreConnected()) throw new Error(await coreUnavailableText())
    return send(chaId, chatId, '', 'suggest')
}

export function beginCorePendingSend(chatId: string): void {
    if (chatId) pendingSendChatIds.add(chatId)
}

export function endCorePendingSend(chatId: string): void {
    if (chatId) pendingSendChatIds.delete(chatId)
}

export function isCoreChatSaveBlocked(chatId: string | undefined): boolean {
    if (!chatId) return false
    return (
        get(coreJobs).has(chatId) ||
        syncingChatIds.has(chatId) ||
        retryChats.has(chatId) ||
        pendingSendChatIds.has(chatId) ||
        rerollTrimmedChatIds.has(chatId)
    )
}

async function buildAuthHeaders(extra?: Record<string, string>): Promise<Record<string, string>> {
    const headers: Record<string, string> = { ...extra }
    try {
        const token = await forageStorage.createAuth()
        if (token) headers['risu-auth'] = token
    } catch (err) {
        console.warn('[coreClient] failed to create auth token:', err)
    }
    return headers
}

// Time and date macros run in the core, which follows this client's timezone.
function timezoneHeader(): Record<string, string> {
    const timezone = Intl.DateTimeFormat().resolvedOptions().timeZone
    return timezone ? { 'x-risu-timezone': timezone } : {}
}

function tempStreamId(jobId: string): string {
    return `${TEMP_STREAM_PREFIX}${jobId}`
}

function findLoadedChat(chaId: string, chatId: string) {
    const db = getDatabase()
    const char = db?.characters?.find((c) => c?.chaId === chaId)
    if (!char) return null
    const chatIdx = char.chats.findIndex((c) => c?.id === chatId)
    if (chatIdx === -1) return null
    const chat = char.chats[chatIdx]
    if (!chat || chat._placeholder) return null
    return { char, chat, chatIdx }
}

// Same messages the core's reroll removes (coreRunner), on this page only.
function trimRerollPreview(chaId: string, chatId: string, jobId: string): void {
    const hidden = trimmedRerollJobs.get(jobId)
    if (syncingChatIds.has(chatId)) {
        if (!hidden) rerollTrimsAfterSync.add(jobId)
        return
    }
    const found = findLoadedChat(chaId, chatId)
    if (!found) return

    const msgs = found.chat.message
    const hide = (from: number, to: number) => {
        rerollTrimmedChatIds.add(chatId)
        for (const msg of msgs.slice(from, to)) if (msg && typeof msg === 'object') removedByPreview.add(msg)
        msgs.splice(from, to - from)
        found.char.reloadKeys += 1
    }
    if (hidden) {
        for (let i = msgs.length - 1; i >= 0; i--) {
            if (hidden.has(msgs[i]?.chatId ?? '')) hide(i, i + 1)
        }
        return
    }
    const ids = new Set<string>()
    trimmedRerollJobs.set(jobId, ids)
    if (msgs.some((m) => m?.chatId === tempStreamId(jobId))) return

    let end = msgs.length
    while (end > 0 && (msgs[end - 1]?.isComment || msgs[end - 1]?.disabled)) {
        end--
    }
    if (end === 0 || msgs[end - 1]?.role === 'user') return
    const saying = msgs[end - 1]?.saying
    let sayingQu = 2
    while (end > 0 && msgs[end - 1]?.role !== 'user') {
        if (msgs[end - 1]?.saying === saying) {
            sayingQu -= 1
            if (sayingQu === 0) break
        }
        end--
    }
    if (end < msgs.length) {
        for (const msg of msgs.slice(end)) if (msg?.chatId) ids.add(msg.chatId)
        hide(end, msgs.length)
    }
}

// A chat loaded while the core rerolls it still holds the old reply on the
// server. In the last stage (4) that reply can already be the new one.
function noteChatHydrated(chaId: string, chatId: string, first = true): void {
    const job = get(coreJobs).get(chatId)
    if (!job || job.chaId !== chaId) return
    // Repeated stage/status updates must not rewrite edits on the same copy.
    if (!ensureEditBaseline(chaId, chatId) && !first) return
    if (job.mode === 'reroll' && (trimmedRerollJobs.has(job.jobId) || job.stage !== 4)) {
        trimRerollPreview(chaId, chatId, job.jobId)
    }
    applyStreamText(job.jobId)
}

// Match the host's retirement of the preview at save time, but keep the
// text for the completion notification if the chat isn't loaded.
function retireStream(chatId: string, revision: string): void {
    const job = get(coreJobs).get(chatId)
    // On reconnect the job and its stream may already follow this input save.
    if (!job || job.revision === revision) return
    const stream = streamTexts.get(job.jobId)
    if (stream) stream.saved = true
}

function applyStreamText(jobId: string): void {
    const stream = streamTexts.get(jobId)
    if (!stream || stream.saved) return
    const { chaId, chatId, text, separateContinuation, continuesInput, complete } = stream
    const activeJob = get(coreJobs).get(chatId)
    if (!activeJob || activeJob.jobId !== jobId || activeJob.chaId !== chaId) return

    const found = findLoadedChat(chaId, chatId)
    if (!found) return
    if (activeJob.mode === 'reroll') {
        trimRerollPreview(chaId, chatId, jobId)
    }

    const msgs = found.chat.message
    if (activeJob.mode === 'continue' && !separateContinuation) {
        let target: any = null
        for (let i = msgs.length - 1; i >= 0; i--) {
            if (msgs[i]?.role === 'char' && !msgs[i]?.isComment && !msgs[i]?.disabled) {
                target = msgs[i]
                break
            }
        }
        if (target) {
            streamedTexts.add(target)
            target.data = text
            found.chat.isStreaming = true
            found.chat.streamComplete = complete
            found.char.reloadKeys += 1
            return
        }
    }

    if (continuesInput) {
        // The reply is written after the text just sent, in the same message.
        // Until that message arrives here, the preview row shows both.
        const target = msgs[msgs.length - 1]
        if (target && !isStreamPreview(target) && (streamedTexts.has(target) || (target.role === 'user' && text.startsWith(target.data)))) {
            streamedTexts.add(target)
            target.data = text
            found.chat.isStreaming = true
            found.chat.streamComplete = complete
            found.char.reloadKeys += 1
            return
        }
    }

    const targetId = tempStreamId(jobId)
    let existing = msgs[msgs.length - 1]
    if (!existing || existing.chatId !== targetId) {
        existing = msgs.find((m) => m?.chatId === targetId)
    }

    if (existing) {
        existing.data = text
    } else {
        msgs.push({
            role: 'char',
            data: text,
            saying: found.char.chaId,
            time: Date.now(),
            chatId: targetId,
        })
    }
    found.chat.isStreaming = true
    found.chat.streamComplete = complete
    found.char.reloadKeys += 1
}

// A server script asked for a redraw: redraw once the chat sync it caused
// lands, and once more after the core's next DB patch (global variables).
const redrawAfterSync = new Set<string>()
let redrawOnDbPatchUntil = 0

function redrawChats() {
    ReloadGUIPointer.update((v) => v + 1)
}

export async function syncChatFromServer(chaId: string, chatId: string): Promise<void> {
    const found = findLoadedChat(chaId, chatId)
    if (!found) {
        if (isHydrating(chaId, chatId)) retryChats.set(chatId, chaId)
        else retryChats.delete(chatId)
        rerollTrimmedChatIds.delete(chatId)
        return
    }

    syncingChatIds.add(chatId)
    try {
        // The reload replaces this copy: send the user's edits first.
        if (editBaselines.has(chatId)) await flushChatEdits(chatId)
        const varsBefore = JSON.stringify(found.chat.scriptstate ?? {})
        const refreshed = await reloadChatFromServer(found.char.chats, found.chatIdx, chaId)
        if (!refreshed && findLoadedChat(chaId, chatId)) throw new Error('Chat reload returned no data')
        retryChats.delete(chatId)
        resetEditBaseline(chaId, chatId)
        if (refreshed) {
            rerollTrimmedChatIds.delete(chatId)
            const currentFound = findLoadedChat(chaId, chatId)
            if (currentFound) {
                currentFound.char.reloadKeys += 1
            }
            // Scripts now run on the server, so their reloadDisplay never
            // reaches this page. Chat variables feed every message's display,
            // so redraw when the server changed them.
            if (JSON.stringify(refreshed.scriptstate ?? {}) !== varsBefore) {
                ReloadGUIPointer.update((v) => v + 1)
            }
            syncActiveChatEmotion()
        }
    } catch (err) {
        if (!retryChats.has(chatId)) notifyError(language.coreChatSyncFailed)
        retryChats.set(chatId, chaId)
        console.error(`[coreClient] failed to reload chat ${chaId}/${chatId}:`, err)
    } finally {
        syncingChatIds.delete(chatId)
        const job = get(coreJobs).get(chatId)
        if (job?.mode === 'reroll' && (trimmedRerollJobs.has(job.jobId) || rerollTrimsAfterSync.delete(job.jobId))) {
            trimRerollPreview(chaId, chatId, job.jobId)
        }
        // A stream may have arrived while the previous server copy was loading.
        if (job) applyStreamText(job.jobId)
        if (redrawAfterSync.delete(chatId)) redrawChats()
    }
}

function noteTerminalJob(jobId: string, unobserved: { error?: string } | null = null) {
    terminalJobs.set(jobId, unobserved)
    if (terminalJobs.size > 50) terminalJobs.delete(terminalJobs.keys().next().value!)
    streamTexts.delete(jobId)
    trimmedRerollJobs.delete(jobId)
    rerollTrimsAfterSync.delete(jobId)
}

function latestCharMessageText(chaId: string, chatId: string): string {
    const found = findLoadedChat(chaId, chatId)
    if (!found) return ''
    const msgs = found.chat.message
    if (!Array.isArray(msgs)) return ''
    for (let i = msgs.length - 1; i >= 0; i--) {
        const msg = msgs[i]
        if (msg && msg.role === 'char' && !msg.isComment && !msg.disabled && typeof msg.data === 'string') {
            return msg.data
        }
    }
    return ''
}

function handleLiveGenerationComplete(
    jobId: string,
    chaId: string,
    chatId: string,
    event: any,
    fallbackText: string,
    syncPromise: Promise<void> | null,
): void {
    if (event.mode === 'trigger') return
    if (notifiedCompletionJobIds.has(jobId)) return
    notifiedCompletionJobIds.add(jobId)
    if (notifiedCompletionJobIds.size > 100) {
        const oldest = notifiedCompletionJobIds.keys().next().value
        if (oldest !== undefined) notifiedCompletionJobIds.delete(oldest)
    }

    if (typeof event.translationError === 'string' && event.translationError) {
        reportJobFailure(`${jobId}:translate`, event.translationError)
    }
    if (typeof event.displayError === 'string' && event.displayError) {
        reportJobFailure(`${jobId}:display`, event.displayError)
    }
    if (typeof event.emotionError === 'string' && event.emotionError) {
        reportJobFailure(`${jobId}:emotion`, event.emotionError)
    }
    if (typeof event.ttsError === 'string' && event.ttsError) {
        reportJobFailure(`${jobId}:tts`, event.ttsError)
    }
    if (typeof event.suggestError === 'string' && event.suggestError) {
        reportJobFailure(`${jobId}:suggest`, `${language.coreAutoSuggestFailed} (${event.suggestError})`)
    }

    if (event.generated !== true) return

    const db = getDatabase()
    if (db?.playMessage) {
        void playNotificationSound(db.messageSound, db.messageSoundVolume)
    }
    if (event.translated === true && db?.playMessageOnTranslateEnd) {
        void playNotificationSound(db.translateSound, db.translateSoundVolume)
    }
    if (db?.notification) {
        const elapsedMs = typeof event.elapsedMs === 'number' && Number.isFinite(event.elapsedMs) && event.elapsedMs >= 0
            ? event.elapsedMs
            : 0
        const character = typeof event.character === 'string' && event.character
            ? event.character
            : (findLoadedChat(chaId, chatId)?.char?.name ?? '')
        void (async () => {
            if (syncPromise) {
                try { await syncPromise } catch {}
            }
            const body = latestCharMessageText(chaId, chatId) || fallbackText || character
            await notifyGenerationComplete({ elapsedMs, character, body })
        })()
    }
}

async function handleCorePermissionRequest(key: string, pluginName: string, permission: string): Promise<void> {
    if (handlingPermissionKeys.has(key)) return
    handlingPermissionKeys.add(key)
    resolvedPermissionKeys.delete(key)
    try {
        const { answerCorePermissionRequest } = await import('../plugins/apiV3/v3.svelte')
        if (resolvedPermissionKeys.has(key)) {
            return
        }
        const decided = await answerCorePermissionRequest({ key, pluginName, permission })
        if (typeof decided === 'boolean' && !resolvedPermissionKeys.has(key)) {
            const res = await fetch('/api/core/permission-answered', {
                method: 'POST',
                headers: await buildAuthHeaders({ 'Content-Type': 'application/json' }),
                credentials: 'same-origin',
                body: JSON.stringify({ key }),
            })
            if (!res.ok) {
                console.warn(`[coreClient] failed to report answered permission (${res.status})`)
            }
        }
    } catch (err) {
        console.warn('[coreClient] failed to handle permission request:', err)
    } finally {
        handlingPermissionKeys.delete(key)
        resolvedPermissionKeys.delete(key)
    }
}

function handleSseEvent(event: any): void {
    if (!event || typeof event !== 'object') return

    if (event.type === 'input-saved') {
        acknowledgeDraft(event.submissionId)
        return
    }

    if (event.type === 'job') {
        const { jobId, chaId, chatId, state, error } = event
        if (typeof jobId !== 'string' || typeof chaId !== 'string' || typeof chatId !== 'string') {
            return
        }
        if (terminalJobs.has(jobId)) return
        statusVersion++
        if (state === 'queued' || state === 'started') {
            const first = get(coreJobs).get(chatId)?.jobId !== jobId
            const mode = parseSendMode(event.mode)
            coreJobs.update((m) => {
                const next = new Map(m)
                const info: CoreJobInfo = { jobId, chaId, chatId, state }
                if (typeof event.revision === 'string') info.revision = event.revision
                if (mode) info.mode = mode
                if (event.manualTrigger === true) info.manualTrigger = true
                const stage = parseStage(event.stage)
                if (stage) info.stage = stage
                next.set(chatId, info)
                return next
            })
            if (first) rememberJobs()
            noteChatHydrated(chaId, chatId, first)
            return
        }
        if (state === 'done' || state === 'error' || state === 'aborted') {
            const lastStreamText = streamTexts.get(jobId)?.text ?? ''
            if (state === 'done') {
                recordServerFailedTranslations(event.failedTranslationMessageIds)
            }
            noteTerminalJob(jobId)
            clearRemoteRequestStatusesForChat(chatId)
            let syncPromise: Promise<void> | null = null
            if (state !== 'done' || !event.revision || chatRevisions.get(chatId) !== event.revision ||
                findLoadedChat(chaId, chatId)?.chat.isStreaming || rerollTrimmedChatIds.has(chatId)) {
                syncPromise = syncChatFromServer(chaId, chatId)
                void syncPromise
            }
            coreJobs.update((m) => {
                const cur = m.get(chatId)
                if (!cur || cur.jobId !== jobId) return m
                const next = new Map(m)
                next.delete(chatId)
                return next
            })
            // Send what is left; the next job starts from a new baseline.
            if (editBaselines.has(chatId)) {
                void flushChatEdits(chatId).finally(() => {
                    if (!isCoreWorkingOn(chatId)) editBaselines.delete(chatId)
                })
            }
            if (state === 'done') {
                handleLiveGenerationComplete(jobId, chaId, chatId, event, lastStreamText, syncPromise)
            } else if (state === 'error') {
                reportJobFailure(jobId, error || language.coreJobInterrupted)
            }
            rememberJobs()
            if (event.reloadDisplay === true) {
                if (syncingChatIds.has(chatId)) redrawAfterSync.add(chatId)
                else redrawChats()
                redrawOnDbPatchUntil = Date.now() + 5000
            }
        }
        return
    }

    if (event.type === 'batch') {
        upsertCoreBatch(event.batch)
        return
    }

    if (event.type === 'batch-dismissed') {
        if (typeof event.jobId === 'string' && event.jobId) {
            coreBatches.update((m) => {
                if (!m.has(event.jobId)) return m
                const next = new Map(m)
                next.delete(event.jobId)
                return next
            })
        }
        return
    }

    if (event.type === 'request-status') {
        if (event.cleared === true) {
            sseClearedStatusSeq = ++requestStatusSeq
            sseTouchedStatusSeq.clear()
            clearRemoteRequestStatuses()
            return
        }
        if (typeof event.removed === 'string' && event.removed) {
            touchSseRequestStatus(event.removed)
            removeRemoteRequestStatus(event.removed)
            return
        }
        if (getDatabase()?.showRequestStatus === false) {
            clearRemoteRequestStatuses()
            return
        }
        const snap = sanitizeRequestStatusSnapshot(event.entry)
        if (snap) {
            touchSseRequestStatus(snap.id)
            const serverNow = typeof event.serverNow === 'number' && Number.isFinite(event.serverNow)
                ? event.serverNow
                : undefined
            applyRemoteRequestStatus(snap, serverNow)
        }
        return
    }

    if (event.type === 'emotion') {
        applySyncedEmotionEvent(event)
        return
    }

    if (event.type === 'tts') {
        void handleLiveTtsEvent(event)
        return
    }

    if (event.type === 'stream') {
        const { jobId, chaId, chatId } = event
        if (typeof jobId !== 'string' || typeof chaId !== 'string' || typeof chatId !== 'string') return
        if (terminalJobs.has(jobId)) return
        const text = applyStreamEvent(streamTexts.get(jobId)?.text, event)
        if (text === null) {
            // Missed an update: reconnect, which resends each running stream in full.
            streamTexts.delete(jobId)
            closeEventStream()
            void connectEventStream()
            return
        }
        streamTexts.set(jobId, { chaId, chatId, text, separateContinuation: event.separateContinuation === true,
            continuesInput: event.continuesInput === true, complete: event.complete === true })
        applyStreamText(jobId)
        return
    }

    if (event.type === 'db-patch' || event.type === 'asset-manifest') {
        const themeBefore = event.type === 'db-patch' && event.origin === 'core' ? themeText() : null
        enqueueRemoteDbEvent(event)
        if (themeBefore !== null) {
            // A plugin in the core may have changed the colors.
            void applyPendingRemoteDbEvents().then(() => {
                if (themeText() === themeBefore) return
                updateColorScheme()
                updateTextThemeAndCSS()
            }).catch(() => {})
        }
        if (event.type === 'db-patch' && event.origin === 'core' && Date.now() <= redrawOnDbPatchUntil) {
            redrawOnDbPatchUntil = 0
            void applyPendingRemoteDbEvents().then(redrawChats)
        }
        return
    }

    if (event.type === 'plugin-storage') {
        const mySessionId = forageStorage.realStorage?.getSessionId?.()
        if (typeof event.origin === 'string' && mySessionId && event.origin === mySessionId) {
            return
        }
        const keys = (Array.isArray(event.keys) ? event.keys : []).map(keyFromKvKey).filter((k): k is string => k !== null)
        if (keys.length > 0) {
            void invalidatePluginStorageKeys(keys).catch((err) => console.warn('[core] plugin storage invalidation failed', err))
        }
        return
    }

    if (event.type === 'chat-updated') {
        const mySessionId = forageStorage.realStorage?.getSessionId?.()
        if (typeof event.origin === 'string' && mySessionId && event.origin === mySessionId) {
            return
        }
        const { chaId, chatId } = event
        if (typeof chaId === 'string' && typeof chatId === 'string') {
            statusVersion++
            if (typeof event.revision === 'string') {
                if (chatRevisions.get(chatId) === event.revision) return
                chatRevisions.set(chatId, event.revision)
                retireStream(chatId, event.revision)
            }
            void syncChatFromServer(chaId, chatId)
        }
    }

    if (event.type === 'permission-request') {
        const { key, pluginName, permission } = event
        if (typeof key === 'string' && typeof pluginName === 'string' && typeof permission === 'string') {
            void handleCorePermissionRequest(key, pluginName, permission)
        }
        return
    }

    if (event.type === 'core-outage') {
        showOutage(event.state)
        return
    }

    if (event.type === 'core-alert') {
        if (typeof event.alertId === 'string' && event.alert && typeof event.alert.type === 'string') {
            void showCoreAlert(event.alertId, event.alert, event.wait === true)
        }
        return
    }

    if (event.type === 'core-alert-resolved') {
        if (typeof event.alertId === 'string') resolveCoreAlert(event.alertId)
        return
    }

    if (event.type === 'permission-resolved') {
        if (typeof event.key === 'string' && handlingPermissionKeys.has(event.key)) {
            resolvedPermissionKeys.add(event.key)
        }
        return
    }
}

function clearSseReconnectTimer(): void {
    if (sseReconnectTimer !== null) {
        clearTimeout(sseReconnectTimer)
        sseReconnectTimer = null
    }
}

function closeEventStream(): void {
    clearSseReconnectTimer()
    if (sseAbort) {
        sseAbort.abort()
        sseAbort = null
    }
    sseActive = false
}

// A mobile connection can die without closing. Reconnecting also reads the
// server's status, which reloads chats whose changes were missed.
function reconnectIfSilentSince(time: number): void {
    if (!started || !sseActive || lastSseActivityAt >= time) return
    if (document.visibilityState !== 'visible') return
    closeEventStream()
    void connectEventStream()
}

function expectEventSince(time: number): void {
    setTimeout(() => reconnectIfSilentSince(time), SSE_REPLY_WITHIN_MS)
}

function scheduleSseReconnect(): void {
    if (!started || sseReconnectTimer !== null) return
    sseReconnectTimer = setTimeout(() => {
        sseReconnectTimer = null
        if (started) {
            void connectEventStream()
        }
    }, SSE_RECONNECT_DELAY_MS)
}

async function connectEventStream(): Promise<void> {
    if (!started || sseActive) return
    clearSseReconnectTimer()

    const controller = new AbortController()
    sseAbort = controller
    sseActive = true
    lastSseActivityAt = Date.now()

    try {
        const res = await fetch('/api/core/events', {
            method: 'GET',
            headers: await buildAuthHeaders({ Accept: 'text/event-stream', ...timezoneHeader() }),
            credentials: 'same-origin',
            signal: controller.signal,
        })
        if (!res.ok || !res.body) {
            throw new Error(`SSE HTTP ${res.status}`)
        }

        lastSseActivityAt = Date.now()
        // A new connection starts with the full text of each running stream.
        streamTexts.clear()
        // Reconcile any jobs that may have finished while disconnected
        void pollCoreStatus({ skipStreamStart: true })

        const reader = res.body.getReader()
        const decoder = new TextDecoder()
        let buffer = ''
        let dataLines: string[] = []

        while (true) {
            const { value, done } = await reader.read()
            if (done) {
                break
            }
            lastSseActivityAt = Date.now()
            buffer += decoder.decode(value, { stream: true })

            let nlIdx: number
            while ((nlIdx = buffer.indexOf('\n')) !== -1) {
                // A stream resync replaced this connection: drop its leftovers.
                if (controller.signal.aborted) break
                let line = buffer.slice(0, nlIdx)
                buffer = buffer.slice(nlIdx + 1)
                if (line.endsWith('\r')) line = line.slice(0, -1)

                if (line === '') {
                    if (dataLines.length > 0) {
                        const raw = dataLines.join('\n')
                        dataLines = []
                        try {
                            handleSseEvent(JSON.parse(raw))
                        } catch (err) {
                            console.warn('[coreClient] invalid SSE JSON:', err)
                        }
                    }
                    continue
                }
                if (line.startsWith(':')) continue
                if (line.startsWith('data:')) {
                    dataLines.push(line.slice(5).trimStart())
                }
            }
        }
    } catch (err: any) {
        if (err?.name !== 'AbortError') {
            console.warn('[coreClient] SSE disconnected:', err?.message || err)
        }
    } finally {
        if (sseAbort === controller) {
            sseAbort = null
            sseActive = false
            if (started) {
                scheduleSseReconnect()
            }
        }
    }
}

function reconcileJobsFromStatus(serverJobs: any[], changes: any[]): void {
    const activeByChat = new Map<string, CoreJobInfo>()
    const observed = readObservedJobs()
    const reloads = new Map(retryChats)
    const prev = get(coreJobs)
    for (const j of serverJobs) {
        if (!j || typeof j.jobId !== 'string' || typeof j.chaId !== 'string' || typeof j.chatId !== 'string') continue
        acknowledgeDraft(j.savedSubmissionId)
        const wasObserved = observed.delete(j.jobId) || prev.get(j.chatId)?.jobId === j.jobId
        if (j.state === 'done' || j.state === 'aborted' || j.state === 'error') {
            if (j.state === 'done') {
                recordServerFailedTranslations(j.failedTranslationMessageIds)
            }
            if (terminalJobs.has(j.jobId)) continue
            const error = j.state === 'error' ? j.error || language.coreJobInterrupted : undefined
            if (wasObserved) {
                if (error) reportJobFailure(j.jobId, error)
                reloads.set(j.chatId, j.chaId)
            }
            noteTerminalJob(j.jobId, wasObserved ? null : { error })
            continue
        }
        if (!terminalJobs.has(j.jobId) && (j.state === 'queued' || j.state === 'started')) {
            const mode = parseSendMode(j.mode)
            const info: CoreJobInfo = {
                jobId: j.jobId,
                chaId: j.chaId,
                chatId: j.chatId,
                state: j.state,
            }
            if (mode) info.mode = mode
            if (j.manualTrigger === true) info.manualTrigger = true
            const stage = parseStage(j.stage)
            if (stage) info.stage = stage
            activeByChat.set(j.chatId, info)
        }
    }

    const revisions = new Map<string, string>()
    for (const change of changes) {
        const { chaId, chatId, revision } = change
        if (typeof chaId !== 'string' || typeof chatId !== 'string' || typeof revision !== 'string') continue
        revisions.set(chatId, revision)
        if (hasChatBaseline && chatRevisions.get(chatId) !== revision) {
            retireStream(chatId, revision)
            reloads.set(chatId, chaId)
        }
    }
    hasChatBaseline = true
    chatRevisions.clear()
    for (const [chatId, revision] of revisions) chatRevisions.set(chatId, revision)
    // A restarted server may have lost its in-memory job history.
    for (const jobId of observed) {
        if (terminalJobs.has(jobId)) continue
        reportJobFailure(jobId, language.coreJobInterrupted)
        noteTerminalJob(jobId)
    }
    for (const [chatId, prevJob] of prev.entries()) {
        const nextJob = activeByChat.get(chatId)
        if (!nextJob || nextJob.jobId !== prevJob.jobId) {
            if (!terminalJobs.has(prevJob.jobId)) {
                reportJobFailure(prevJob.jobId, language.coreJobInterrupted)
                noteTerminalJob(prevJob.jobId)
            }
            reloads.set(chatId, prevJob.chaId)
        }
    }

    // Start reload before removing from coreJobs so save blocker has no gap
    for (const [chatId, chaId] of reloads) void syncChatFromServer(chaId, chatId)

    coreJobs.set(activeByChat)
    rememberJobs()
    for (const info of activeByChat.values()) {
        noteChatHydrated(info.chaId, info.chatId, prev.get(info.chatId)?.jobId !== info.jobId)
    }
}

/** Starts the core if the server let it sleep; answers once it is ready (or will not be). */
export async function wakeCore(): Promise<void> {
    try {
        await fetch('/api/core/wake', {
            method: 'POST',
            headers: await buildAuthHeaders(timezoneHeader()),
            credentials: 'same-origin',
            // The server answers sooner; this is for a connection that died.
            signal: AbortSignal.timeout(60_000),
        })
    } catch (err) {
        console.warn('[coreClient] could not wake the core:', err)
    }
}

// Coming back to a page that stayed open: like a page load, it is covered
// until the plugins are there again.
let coreWaking = false
async function showCoreWaking(): Promise<void> {
    if (coreWaking || !get(loadedStore) || document.visibilityState === 'hidden') return
    coreWaking = true
    const release = claimLoadingOverlay(language.coreWaking)
    try {
        await wakeCore()
    } finally {
        coreWaking = false
        release()
    }
}

export async function pollCoreStatus(opts?: { skipStreamStart?: boolean }): Promise<boolean> {
    const version = ++statusVersion
    const pollStartStatusSeq = requestStatusSeq
    const run = (async (): Promise<boolean> => {
        try {
            const res = await fetch('/api/core/status', {
                method: 'GET',
                headers: await buildAuthHeaders(),
                credentials: 'same-origin',
            })
            if (version !== statusVersion) return get(coreConnected)
            if (!res.ok) {
                coreConnected.set(false)
                coreEnabled.set(false)
                clearRemoteRequestStatuses()
                return false
            }
            const data = await res.json()
            if (version !== statusVersion) return get(coreConnected)
            const connected = !!data?.connected
            coreConnected.set(connected)
            coreEnabled.set(connected)
            if (data?.waking === true) void showCoreWaking()

            // A slower status response must not undo a newer SSE update or send.
            if (Array.isArray(data?.jobs)) {
                reconcileJobsFromStatus(data.jobs, Array.isArray(data.chatChanges) ? data.chatChanges : [])
            }
            if (Array.isArray(data?.batches)) {
                reconcileBatchesFromStatus(data.batches)
            }
            if (!connected || getDatabase()?.showRequestStatus === false) {
                clearRemoteRequestStatuses()
            } else if (Array.isArray(data?.requestStatuses) && sseClearedStatusSeq <= pollStartStatusSeq) {
                const activeStatusIds = new Set<string>()
                for (const item of data.requestStatuses) {
                    const snap = sanitizeRequestStatusSnapshot(item?.entry)
                    if (!snap) continue
                    activeStatusIds.add(snap.id)
                    if ((sseTouchedStatusSeq.get(snap.id) ?? 0) > pollStartStatusSeq) {
                        continue
                    }
                    const serverNow = typeof item?.serverNow === 'number' && Number.isFinite(item.serverNow)
                        ? item.serverNow
                        : undefined
                    applyRemoteRequestStatus(snap, serverNow)
                }
                for (const [id, seq] of sseTouchedStatusSeq) {
                    if (seq > pollStartStatusSeq) {
                        activeStatusIds.add(id)
                    }
                }
                reconcileRemoteRequestStatuses(activeStatusIds)
            }
            if (Array.isArray(data?.emotions)) {
                for (const item of data.emotions) {
                    applySyncedEmotionEvent(item)
                }
            }
            if (connected && !opts?.skipStreamStart && !sseActive) {
                void connectEventStream()
            }
            return connected
        } catch (err) {
            if (version !== statusVersion) return get(coreConnected)
            console.warn('[coreClient] status sync failed:', err)
            coreConnected.set(false)
            coreEnabled.set(false)
            clearRemoteRequestStatuses()
            return false
        } finally {
            initialStatusChecked = true
        }
    })()
    statusPollInFlight = run
    return await run.finally(() => {
        if (statusPollInFlight === run) {
            statusPollInFlight = null
        }
    })
}

// ---- dialogs of chat triggers run in the core ----

const seenCoreAlerts = new Set<string>()
const resolvedCoreAlerts = new Set<string>()
let shownCoreAlert: { alertId: string; value: unknown } | null = null

async function showCoreAlert(alertId: string, alert: Record<string, unknown>, wait: boolean) {
    // A reconnect replays dialogs still waiting.
    if (seenCoreAlerts.has(alertId)) return
    seenCoreAlerts.add(alertId)
    // One dialog at a time, as on this device.
    await waitAlert()
    if (typeof alert.type === 'string' && alert.type.startsWith('native-')) {
        // A browser closes the dialogs of a page in the background by itself.
        while (document.visibilityState === 'hidden') {
            await new Promise((resolve) => document.addEventListener('visibilitychange', resolve, { once: true }))
        }
        if (resolvedCoreAlerts.has(alertId)) return
        await answerCoreAlert(alertId, showNativeDialog(alert))
        return
    }
    if (resolvedCoreAlerts.has(alertId)) return
    const value = { ...alert } as any
    shownCoreAlert = { alertId, value }
    alertStore.set(value)
    if (!wait) return
    await waitAlert()
    if (shownCoreAlert?.alertId === alertId) shownCoreAlert = null
    if (resolvedCoreAlerts.has(alertId)) return
    const answer = get(alertStore).msg
    await answerCoreAlert(alertId, typeof answer === 'string' ? answer : '')
}

// confirm(), prompt() and alert() of a plugin window, as the browser shows them.
function showNativeDialog(alert: Record<string, unknown>): string {
    const msg = String(alert.msg ?? '')
    if (alert.type === 'native-prompt') {
        const text = window.prompt(msg, String(alert.defaultPrompt ?? ''))
        return JSON.stringify({ accept: text !== null, text: text ?? '' })
    }
    if (alert.type === 'native-confirm') return JSON.stringify({ accept: window.confirm(msg) })
    window.alert(msg)
    return JSON.stringify({ accept: true })
}

async function answerCoreAlert(alertId: string, answer: string): Promise<void> {
    try {
        await fetch('/api/core/alert-answer', {
            method: 'POST',
            headers: await buildAuthHeaders({ 'Content-Type': 'application/json' }),
            credentials: 'same-origin',
            body: JSON.stringify({ alertId, answer }),
        })
    } catch (err) {
        console.warn('[coreClient] failed to answer core dialog:', err)
    }
}

// Answered elsewhere, or no longer waited for.
function resolveCoreAlert(alertId: string) {
    resolvedCoreAlerts.add(alertId)
    if (shownCoreAlert?.alertId === alertId && get(alertStore) === shownCoreAlert.value) {
        shownCoreAlert = null
        alertStore.set({ type: 'none', msg: '' })
    }
}

function themeText(): string {
    const db = getDatabase()
    return JSON.stringify([db.colorSchemeName, db.colorScheme, db.textTheme, db.customTextTheme, db.font, db.customFont, db.customCSS])
}

type ChatPreview = { kind: 'body'; prompt: unknown } | { kind: 'messages'; messages: OpenAIChat[] }

// Both the hotkey and developer tools preview the saved conversation. Omitting
// text is intentional: even an empty string can insert a say-nothing row.
export async function previewCurrentChat(messagesOnly = false): Promise<ChatPreview | null> {
    if (!isNodeServer && !isServerCoreEnabled()) {
        const engine = await import('../process/index.svelte')
        const { endAllGenerations } = await import('../process/generationState')
        try {
            if (!await engine.sendChat(-1, { preview: messagesOnly, previewPrompt: !messagesOnly })) return null
            if (messagesOnly) return { kind: 'messages', messages: safeStructuredClone(engine.previewFormated) }
            return { kind: 'body', prompt: JSON.parse(engine.previewBody) }
        } finally {
            endAllGenerations()
        }
    }
    const char = getDatabase().characters[get(selectedCharID)]
    const chaId = char?.chaId
    const chatId = char?.chats[char.chatPage]?.id
    if (!chaId || !chatId) throw new Error(language.errors.chatLoadFailed)
    if (isCoreChatSaveBlocked(chatId)) throw new Error(language.errors.chatStillGenerating)
    if (!await ensureCoreConnected()) throw new Error(await coreUnavailableText())
    if (!await flushSaves()) throw new Error(language.archiveSaveFailed)
    const response = await fetch('/api/core/preview', {
        method: 'POST',
        headers: await buildAuthHeaders({ 'Content-Type': 'application/json' }),
        credentials: 'same-origin',
        body: JSON.stringify({ chaId, chatId, messagesOnly }),
    })
    const result = await response.json().catch(() => ({}))
    if (!response.ok || !result.ok || result.prompt == null || (messagesOnly && !Array.isArray(result.prompt))) {
        throw new Error(result.error || language.coreUnavailable)
    }
    return messagesOnly ? { kind: 'messages', messages: result.prompt } : { kind: 'body', prompt: result.prompt }
}

// Hypa summaries are HTML translation inputs with no message or character
// edittrans rules. Preserve that context also when the server does the work.
export async function translateSummary(text: string, regenerate: boolean): Promise<string> {
    const server = !isCoreRuntime() && (isNodeServer || isServerCoreEnabled())
    const char = getDatabase().characters[get(selectedCharID)]
    const chaId = char?.chaId
    const chatId = char?.chats[char.chatPage]?.id
    const { translateHTML } = await import('../translator/translator')
    if (!server || !text) return translateHTML(text, false, '', -1, regenerate)
    if (!chaId || !chatId) throw new Error(language.errors.chatLoadFailed)
    return translateHTML(text, false, '', -1, regenerate, {
        coreBusy: () => get(coreJobs).size > 0,
        requestBody: (body, retry) => translateBody({ chaId, chatId, index: -1, messageId: '', summary: true }, body, retry),
    })
}

export interface BodyTranslationTarget {
    summary?: boolean
    chaId: string
    chatId: string
    messageId: string
    index: number
}

const bodyTranslations = new Map<string, Promise<{ value: string; fresh: boolean }>>()

export function translateBody(target: BodyTranslationTarget, text: string, regenerate: boolean) {
    const body = JSON.stringify({ ...target, text, regenerate })
    const pending = bodyTranslations.get(body)
    if (pending) return pending
    const task = (async () => {
        if (!target.chaId || !target.chatId || !await ensureCoreConnected()) throw new Error(language.coreUnavailable)
        const response = await fetch('/api/core/translate-body', {
            method: 'POST',
            headers: await buildAuthHeaders({ 'Content-Type': 'application/json' }),
            credentials: 'same-origin',
            body,
        })
        const result = await response.json().catch(() => ({}))
        if (!response.ok || typeof result.translation !== 'string') throw new Error(result.error || language.coreUnavailable)
        return { value: result.translation as string, fresh: result.fresh === true }
    })().finally(() => bodyTranslations.delete(body))
    bodyTranslations.set(body, task)
    return task
}

export async function translateInput(chaId: string, chatId: string, text: string, reverse: boolean): Promise<string> {
    if (!await ensureCoreConnected()) throw new Error(await coreUnavailableText())
    const response = await fetch('/api/core/translate-input', {
        method: 'POST',
        headers: await buildAuthHeaders({ 'Content-Type': 'application/json' }),
        credentials: 'same-origin',
        body: JSON.stringify({ chaId, chatId, text, reverse }),
    })
    const result = await response.json().catch(() => ({}))
    if (!response.ok || typeof result.translation !== 'string') throw new Error(result.error || language.coreUnavailable)
    return result.translation
}

export async function send(
    chaId: string,
    chatId: string,
    text: string,
    mode: CoreSendMode | 'trigger' = 'send',
    trigger?: CoreTriggerRequest,
    draft?: SubmittedDraft,
    waitForTrigger = false,
    continueInput = false,
): Promise<{ jobId: string }> {
    if (syncingChatIds.has(chatId) || retryChats.has(chatId)) await syncChatFromServer(chaId, chatId)
    if (retryChats.has(chatId)) throw new Error(language.coreChatSyncFailed)
    const wasPending = pendingSendChatIds.has(chatId)
    if (wasPending) pendingSendChatIds.delete(chatId)
    try {
        const [flushed] = await Promise.all([flushSaves(), draft?.ready])
        if (!flushed) {
            throw new Error(language.archiveSaveFailed)
        }
    } finally {
        if (wasPending) pendingSendChatIds.add(chatId)
    }
    ensureEditBaseline(chaId, chatId)
    const sentAt = Date.now()
    let res: Response
    try {
        res = await fetch('/api/core/send', {
            method: 'POST',
            headers: await buildAuthHeaders({ 'Content-Type': 'application/json', ...timezoneHeader() }),
            credentials: 'same-origin',
            body: JSON.stringify({
                chaId, chatId, text, mode, waitForInput: mode === 'send' && !!text,
                submissionId: draft?.submissionId, trigger, ...(waitForTrigger ? { waitForTrigger } : {}),
                ...(continueInput ? { continueInput } : {}),
            }),
        })
    } catch (err) {
        throw err
    }
    const body = await res.json().catch(() => ({}))
    if (res.status === 409 && body.state === 'aborted') {
        throw new DOMException(language.coreInputCancelled, 'AbortError')
    }
    if (!res.ok || typeof body?.jobId !== 'string' || !body.jobId) {
        throw new Error(body?.error || `Core send failed (${res.status})`)
    }
    const jobId = body.jobId
    expectEventSince(sentAt)
    if (waitForTrigger && mode === 'trigger') {
        // A following pipe command may read variables set by this trigger.
        await syncChatFromServer(chaId, chatId)
        if (retryChats.has(chatId)) throw new Error(language.coreChatSyncFailed)
        return { jobId }
    }
    if (terminalJobs.has(jobId)) {
        const unseen = terminalJobs.get(jobId)
        if (unseen) {
            noteTerminalJob(jobId)
            if (unseen.error) reportJobFailure(jobId, unseen.error)
            rememberJobs()
            await syncChatFromServer(chaId, chatId)
        }
        return { jobId }
    }
    statusVersion++
    coreJobs.update((m) => {
        const next = new Map(m)
        if (!next.has(chatId)) {
            const info: CoreJobInfo = { jobId, chaId, chatId, state: 'queued' }
            if (mode !== 'trigger') info.mode = mode
            else if (trigger?.kind === 'manual') info.manualTrigger = true
            next.set(chatId, info)
        }
        return next
    })
    rememberJobs()
    noteChatHydrated(chaId, chatId)
    return { jobId }
}

// Settles when the job is over, however it ended.
export function waitForJobEnd(chatId: string, jobId: string): Promise<void> {
    return new Promise((resolve) => {
        let unsubscribe: (() => void) | undefined
        let done = false
        unsubscribe = coreJobs.subscribe((jobs) => {
            if (done || jobs.get(chatId)?.jobId === jobId) return
            done = true
            queueMicrotask(() => unsubscribe?.())
            // What the job wrote is loaded before the next message goes out.
            const settle = async () => {
                while (syncingChatIds.has(chatId)) await new Promise((r) => setTimeout(r, 50))
                resolve()
            }
            void settle()
        })
    })
}

export async function sendBatch(req: CoreBatchRequest): Promise<{ jobId: string; batch: CoreBatchInfo }> {
    const { chaId, chatId } = req
    if (!chaId || !chatId) throw new Error(language.errors.chatLoadFailed)
    if (!await ensureCoreConnected()) throw new Error(await coreUnavailableText())
    if (syncingChatIds.has(chatId) || retryChats.has(chatId)) await syncChatFromServer(chaId, chatId)
    if (retryChats.has(chatId)) throw new Error(language.coreChatSyncFailed)
    const wasPending = pendingSendChatIds.has(chatId)
    if (wasPending) pendingSendChatIds.delete(chatId)
    try {
        const flushed = await flushSaves()
        if (!flushed) {
            throw new Error(language.archiveSaveFailed)
        }
    } finally {
        if (wasPending) pendingSendChatIds.add(chatId)
    }

    const res = await fetch('/api/core/batch', {
        method: 'POST',
        headers: await buildAuthHeaders({ 'Content-Type': 'application/json' }),
        credentials: 'same-origin',
        body: JSON.stringify(req),
    })
    const body = await res.json().catch(() => ({}))
    if (res.status === 409) {
        throw new Error(language.coreBatchAlreadyRunning)
    }
    if (!res.ok || typeof body?.jobId !== 'string' || !body.jobId) {
        throw new Error(body?.error || `Core batch failed (${res.status})`)
    }
    const jobId = body.jobId as string
    const batch = upsertCoreBatch(body.batch) ?? {
        jobId,
        chaId,
        chatId,
        batchKind: req.kind,
        state: 'queued' as const,
        startedAt: Date.now(),
        updatedAt: Date.now(),
        ...(req.kind === 'po' ? { fileName: req.fileName } : { clearMode: req.clearMode }),
        progress: {
            total: req.kind === 'multisend' ? req.items.length : 0,
            completed: 0,
            succeeded: 0,
            failed: 0,
            skipped: 0,
        },
        failures: [],
    }
    if (!terminalJobs.has(jobId)) {
        statusVersion++
        coreJobs.update((m) => {
            const next = new Map(m)
            if (!next.has(chatId)) {
                next.set(chatId, { jobId, chaId, chatId, state: 'queued', mode: 'batch' })
            }
            return next
        })
        rememberJobs()
    }
    return { jobId, batch }
}

export async function downloadBatchArtifact(artifactId: string, fallbackFileName = 'translated.po'): Promise<void> {
    if (!artifactId) throw new Error(language.coreBatchDownloadFailed)
    const res = await fetch(`/api/core/batch-artifacts/${encodeURIComponent(artifactId)}`, {
        method: 'GET',
        headers: await buildAuthHeaders(),
        credentials: 'same-origin',
    })
    if (!res.ok) {
        throw new Error(language.coreBatchDownloadFailed)
    }
    const bytes = new Uint8Array(await res.arrayBuffer())
    let fileName = fallbackFileName
    const disposition = res.headers.get('content-disposition') || ''
    const utf8Match = disposition.match(/filename\*=UTF-8''([^;]+)/i)
    if (utf8Match?.[1]) {
        try { fileName = decodeURIComponent(utf8Match[1]) } catch {}
    } else {
        const plainMatch = disposition.match(/filename="([^"]+)"/i)
        if (plainMatch?.[1]) fileName = plainMatch[1]
    }
    await downloadFile(fileName || 'translated.po', bytes)
}

export async function confirmAndDismissBatch(
    batch: Pick<CoreBatchInfo, 'jobId' | 'artifact'>,
    options: {
        confirm: (message: string) => Promise<boolean> | boolean
        confirmMessage: (fileName: string) => string
        dismiss?: (jobId: string) => Promise<void>
    },
): Promise<boolean> {
    if (batch.artifact) {
        const confirmed = await options.confirm(options.confirmMessage(batch.artifact.fileName))
        if (!confirmed) return false
    }
    await (options.dismiss ?? dismissBatch)(batch.jobId)
    return true
}

export async function dismissBatch(jobId: string): Promise<void> {
    if (!jobId) return
    const res = await fetch(`/api/core/batches/${encodeURIComponent(jobId)}`, {
        method: 'DELETE',
        headers: await buildAuthHeaders(),
        credentials: 'same-origin',
    })
    if (!res.ok && res.status !== 404) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body?.error || `Failed to dismiss batch (${res.status})`)
    }
    coreBatches.update((m) => {
        if (!m.has(jobId)) return m
        const next = new Map(m)
        next.delete(jobId)
        return next
    })
}

export async function stop(chatId: string): Promise<void> {
    const sentAt = Date.now()
    let res: Response
    try {
        res = await fetch('/api/core/stop', {
            method: 'POST',
            headers: await buildAuthHeaders({ 'Content-Type': 'application/json' }),
            credentials: 'same-origin',
            body: JSON.stringify({ chatId }),
        })
    } catch (err) {
        throw err
    }
    if (res.status === 404) {
        const prev = get(coreJobs).get(chatId)
        if (prev && !syncingChatIds.has(prev.chatId)) {
            void syncChatFromServer(prev.chaId, prev.chatId)
        }
        coreJobs.update((m) => {
            if (!m.has(chatId)) return m
            const next = new Map(m)
            next.delete(chatId)
            return next
        })
        return
    }
    if (!res.ok) {
        const body = await res.json().catch(() => ({}))
        throw new Error(body?.error || `Core stop failed (${res.status})`)
    }
    expectEventSince(sentAt)
}

// The server reloads its core page when no client has been used for hours.
let lastUseReportAt = 0
async function reportUse() {
    if (document.visibilityState === 'hidden' || Date.now() - lastUseReportAt < USE_REPORT_INTERVAL_MS) return
    lastUseReportAt = Date.now()
    try {
        await fetch('/api/core/activity', {
            method: 'POST',
            headers: await buildAuthHeaders(),
            credentials: 'same-origin',
        })
    } catch {
        // The next use reports again.
    }
}

export function startCoreClient(): void {
    if (started) return
    if (typeof window === 'undefined') return
    // Never run the client subscriber inside core.html
    if (isCoreRuntime()) return

    started = true
    sessionDeactivated = false
    sessionDeactivatedHandler = () => {
        sessionDeactivated = true
    }
    window.addEventListener('risu-session-deactivated', sessionDeactivatedHandler)
    setCoreChatSaveBlocker(isCoreChatSaveBlocked)
    setCoreBlockedEditHandler(noteBlockedEdit)
    setChatHydratedHandler(noteChatHydrated)
    unsubSelectedCharForEmotion = selectedCharID.subscribe(() => {
        queueMicrotask(() => syncActiveChatEmotion())
    })

    void pollCoreStatus()
    statusTimer = setInterval(() => {
        reconnectIfSilentSince(Date.now() - SSE_DEAD_AFTER_MS)
        void pollCoreStatus()
    }, STATUS_POLL_INTERVAL_MS)

    visibilityHandler = () => {
        if (document.visibilityState !== 'visible') {
            // The screen may go off now: send pending edits while we can.
            for (const chatId of editBaselines.keys()) void flushChatEdits(chatId, true)
            return
        }
        if (deferredErrors.size) {
            for (const error of deferredErrors.values()) notifyError(error)
            deferredErrors.clear()
            rememberJobs()
        }
        void pollCoreStatus({ skipStreamStart: true })
        if (!sseActive) {
            clearSseReconnectTimer()
            void connectEventStream()
        } else if (Date.now() - lastSseActivityAt > SSE_STALE_AFTER_MS) {
            // Half-open mobile socket after sleep: force immediate reconnect
            closeEventStream()
            void connectEventStream()
        }
    }
    document.addEventListener('visibilitychange', visibilityHandler)

    for (const type of USE_EVENTS) window.addEventListener(type, reportUse, { capture: true, passive: true })
    document.addEventListener('visibilitychange', reportUse)
    void reportUse()
}

export function stopCoreClient(): void {
    started = false
    statusVersion++
    requestStatusSeq = 0
    sseClearedStatusSeq = 0
    sseTouchedStatusSeq.clear()
    hasChatBaseline = false
    chatRevisions.clear()
    retryChats.clear()
    terminalJobs.clear()
    notifiedCompletionJobIds.clear()
    serverFailedTranslationIds.clear()
    syncedEmotions.clear()
    appliedEmotionRoomByChar.clear()
    playedTtsEventIds.clear()
    if (unsubSelectedCharForEmotion) {
        unsubSelectedCharForEmotion()
        unsubSelectedCharForEmotion = null
    }
    deferredErrors.clear()
    streamTexts.clear()
    clearRemoteRequestStatuses({ includeTerminal: true })
    initialStatusChecked = false
    statusPollInFlight = null
    pendingSendChatIds.clear()
    trimmedRerollJobs.clear()
    rerollTrimsAfterSync.clear()
    rerollTrimmedChatIds.clear()
    handlingPermissionKeys.clear()
    resolvedPermissionKeys.clear()
    setCoreChatSaveBlocker(null)
    setCoreBlockedEditHandler(null)
    setChatHydratedHandler(null)
    for (const pending of editTimers.values()) clearTimeout(pending.timer)
    editTimers.clear()
    editBaselines.clear()
    editFlushes.clear()
    editFailureNotified = false
    if (statusTimer !== null) {
        clearInterval(statusTimer)
        statusTimer = null
    }
    if (visibilityHandler) {
        document.removeEventListener('visibilitychange', visibilityHandler)
        visibilityHandler = null
    }
    for (const type of USE_EVENTS) window.removeEventListener(type, reportUse, { capture: true })
    document.removeEventListener('visibilitychange', reportUse)
    lastUseReportAt = 0
    if (sessionDeactivatedHandler) {
        window.removeEventListener('risu-session-deactivated', sessionDeactivatedHandler)
        sessionDeactivatedHandler = null
    }
    sessionDeactivated = false
    closeEventStream()
    coreConnected.set(false)
    coreEnabled.set(false)
    coreJobs.set(new Map())
    coreBatches.set(new Map())
}

async function coreConnectedNow(): Promise<boolean | null> {
    try {
        const response = await fetch('/api/core/status', {
            headers: await buildAuthHeaders(),
            credentials: 'same-origin',
            cache: 'no-store',
        })
        if (!response.ok) return null
        return (await response.json())?.connected === true
    } catch {
        return null
    }
}

// Home refresh button. With the server core, its page is reloaded too, so
// plugins restart there as after a normal refresh; then this page reloads.
export async function reloadAppAndCore(): Promise<void> {
    if (!isNodeServer && !isServerCoreEnabled()) {
        location.reload()
        return
    }
    await flushSaves()
    const response = await fetch('/api/core/reload', {
        method: 'POST',
        headers: await buildAuthHeaders({ 'Content-Type': 'application/json' }),
        credentials: 'same-origin',
        body: '{}',
    }).catch(() => null)
    if (response?.status === 409) {
        notifyError(language.coreReloadBusy)
        return
    }
    if (response?.ok && (await response.json().catch(() => null))?.ok) {
        const wait = (ms: number) => new Promise((r) => setTimeout(r, ms))
        // Wait for the core to go away and come back before reloading here.
        const until = async (want: boolean, ms: number) => {
            for (const end = Date.now() + ms; Date.now() < end; await wait(300)) {
                if (await coreConnectedNow() === want) return true
            }
            return false
        }
        if (await until(false, 5000)) await until(true, 30000)
    }
    location.reload()
}
