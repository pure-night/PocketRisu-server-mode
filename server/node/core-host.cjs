'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const express = require('express');
const { WebSocketServer } = require('ws');
const { streamUpdate } = require('./core-stream.cjs');

const CORE_KEY_FILENAME = '__core_key';
const CORE_EMOTIONS_FILENAME = '__core_emotions.json';
const CORE_BATCHES_FILENAME = '__core_batches.json';
const CORE_TIMEZONE_FILENAME = '__core_timezone';
const CORE_BATCH_ARTIFACTS_DIR = '__core_batch_artifacts';
const CORE_WS_PATH = '/api/core/ws';
// Plugin UI relay: V3 plugins run only in the core; the client's screen is
// mirrored to the core and the plugins' screen changes come back.
const PLUGIN_UI_WS_PATH = '/api/plugin-ui/ws';
const PLUGIN_UI_TICKET_TTL_MS = 30_000;
const PLUGIN_UI_PING = JSON.stringify({ type: 'pui', op: 'ping' });
const ROOT_DB_KEY = 'database/database.bin';
const AUTH_TIMEOUT_MS = 10_000;
const HEARTBEAT_INTERVAL_MS = 20_000;
const CORE_RECONNECT_GRACE_MS = 10_000;
const SSE_PING_INTERVAL_MS = 15_000;
const PREVIEW_TIMEOUT_MS = 120_000;
const CHAT_EDIT_TIMEOUT_MS = 60_000;
// Memory piles up in a core page that runs for days, so the page is reloaded
// once nobody has used a client for this long.
const IDLE_RELOAD_AFTER_MS = 3 * 60 * 60_000;
const IDLE_CHECK_INTERVAL_MS = 60_000;
// The core is stopped this long after the last connection, reply or plugin
// request ended, and started again by the next page.
const SLEEP_AFTER_MS = 60 * 60_000;
const WAKE_TIMEOUT_MS = 45_000;
// Plugin window messages for a user's own input (a scroll can also come from the plugin).
const PLUGIN_UI_INPUT_OPS = new Set(['ev', 'fev', 'menu', 'frame-edit']);
const MAX_RECENT_FINISHED_JOBS = 20;
const MAX_ACTIVE_REQUEST_STATUSES = 32;
const MAX_SYNCED_EMOTIONS = 200;
const MAX_EMOTION_HISTORY = 5;
const MAX_TTS_CLIPS = 8;
const TTS_CLIP_TTL_MS = 60_000;
const MAX_TTS_AUDIO_BYTES = 15 * 1024 * 1024;
const MAX_PERSISTED_BATCHES = 30;
const MAX_BATCH_FAILURES = 25;
const MAX_BATCH_PAYLOAD_BYTES = 16 * 1024 * 1024;
const MAX_BATCH_ITEMS = 1000;
const RESUMABLE_MODES = new Set(['send', 'reroll', 'continue']);
// How long a kept reply waits for Chromium to come back.
const REPLY_TAKEOVER_MS = 5 * 60_000;
const VALID_SEND_MODES = new Set(['send', 'reroll', 'continue', 'trigger', 'suggest']);
const VALID_BATCH_KINDS = new Set(['po', 'multisend']);
const VALID_BATCH_STAGES = new Set(['input', 'generate', 'postprocess', 'save']);
const VALID_BATCH_STATES = new Set(['queued', 'started', 'done', 'error', 'aborted']);
const VALID_TRIGGER_KINDS = new Set(['button', 'form', 'manual']);
const VALID_EMOTION_VIEW_SCREENS = new Set(['emotion', 'imggen']);
const VALID_TTS_DEVICE_MODES = new Set(['webspeech', 'vits']);
const ALLOWED_TTS_MIME_RE = /^audio\/[a-z0-9.+-]+$/i;
const VALID_CLIP_ID_RE = /^[0-9a-f-]{8,64}$/i;
const VALID_ARTIFACT_ID_RE = /^[0-9a-f-]{8,64}$/i;
const VALID_REQUEST_STATUS_PHASES = new Set([
    'connecting', 'thinking', 'responding', 'retrying', 'stalled', 'background', 'done', 'failed', 'aborted',
]);
const VALID_REQUEST_STATUS_KINDS = new Set(['main', 'translate', 'memory', 'emotion', 'sub']);
const VALID_REQUEST_STATUS_TONES = new Set(['info', 'success', 'warn']);

function isTerminalRequestStatusPhase(phase) {
    return phase === 'done' || phase === 'failed' || phase === 'aborted';
}

function finiteNonNeg(value, fallback = 0) {
    return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : fallback;
}

function clampString(value, maxLen) {
    if (typeof value !== 'string') return '';
    return value.length > maxLen ? value.slice(0, maxLen) : value;
}

function sanitizeStringArray(raw, maxItems = 20, maxLen = 128) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    const seen = new Set();
    for (const item of raw) {
        if (typeof item !== 'string') continue;
        const trimmed = clampString(item.trim(), maxLen);
        if (!trimmed || seen.has(trimmed)) continue;
        seen.add(trimmed);
        out.push(trimmed);
        if (out.length >= maxItems) break;
    }
    return out;
}

function isAllowedEmotionAssetRef(ref) {
    if (typeof ref !== 'string') return false;
    const trimmed = ref.trim();
    if (!trimmed) return false;
    if (trimmed.includes('..') || trimmed.includes('\0')) return false;
    if (trimmed.startsWith('data:image/')) {
        return trimmed.length <= 2048;
    }
    if (trimmed.length > 1024) return false;
    if (
        trimmed.startsWith('assets/') ||
        trimmed.startsWith('cache/viewscreen-imggen/') ||
        trimmed.startsWith('https://') ||
        trimmed.startsWith('http://')
    ) {
        return true;
    }
    return false;
}

function sanitizeEmotionEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const chaId = clampString(raw.chaId, 128).trim();
    const chatId = clampString(raw.chatId, 128).trim();
    if (!chaId || !chatId) return null;
    if (!VALID_EMOTION_VIEW_SCREENS.has(raw.viewScreen)) return null;
    const seq = typeof raw.seq === 'number' && Number.isInteger(raw.seq) && raw.seq > 0 ? raw.seq : -1;
    if (seq < 1) return null;
    const updatedAt = finiteNonNeg(raw.updatedAt, Date.now());
    if (!Array.isArray(raw.history) || raw.history.length === 0) return null;
    const history = [];
    for (const item of raw.history.slice(-MAX_EMOTION_HISTORY)) {
        if (!Array.isArray(item) || item.length < 3) continue;
        const label = clampString(item[0], 120);
        const assetRef = typeof item[1] === 'string' ? item[1].trim() : '';
        const ts = finiteNonNeg(item[2], -1);
        if (!assetRef || !isAllowedEmotionAssetRef(assetRef) || ts < 0) continue;
        history.push([label, assetRef, ts]);
    }
    if (history.length === 0) return null;
    return {
        chaId,
        chatId,
        viewScreen: raw.viewScreen,
        history,
        seq,
        updatedAt,
    };
}

function emotionHistoriesEqual(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i][0] !== b[i][0] || a[i][1] !== b[i][1] || a[i][2] !== b[i][2]) {
            return false;
        }
    }
    return true;
}

// Strict allowlist sanitizer for relayed request progress so raw messages,
// prompts, API keys, headers, or text buffers can never cross to devices.
function sanitizeRequestStatusEntry(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const id = clampString(raw.id, 128).trim();
    if (!id) return null;
    if (!VALID_REQUEST_STATUS_PHASES.has(raw.phase)) return null;
    if (!VALID_REQUEST_STATUS_KINDS.has(raw.kind)) return null;
    const startedAt = finiteNonNeg(raw.startedAt, -1);
    if (startedAt < 0) return null;
    const lastChunkAt = finiteNonNeg(raw.lastChunkAt, startedAt);
    const endedAt = typeof raw.endedAt === 'number' && Number.isFinite(raw.endedAt) && raw.endedAt >= 0
        ? raw.endedAt
        : undefined;
    const retryAttempt = typeof raw.retryAttempt === 'number' && Number.isFinite(raw.retryAttempt) && raw.retryAttempt > 0
        ? Math.floor(raw.retryAttempt)
        : undefined;
    const chatId = typeof raw.chatId === 'string' && raw.chatId.trim()
        ? clampString(raw.chatId.trim(), 128)
        : undefined;
    const error = typeof raw.error === 'string' && raw.error
        ? clampString(raw.error, 300)
        : undefined;
    const badges = [];
    if (Array.isArray(raw.badges)) {
        for (const b of raw.badges) {
            if (!b || typeof b !== 'object') continue;
            const key = clampString(b.key, 40).trim();
            const text = clampString(b.text, 120).trim();
            if (!key || !text) continue;
            const badge = { key, text };
            if (VALID_REQUEST_STATUS_TONES.has(b.tone)) badge.tone = b.tone;
            badges.push(badge);
            if (badges.length >= 8) break;
        }
    }
    const entry = {
        id,
        kind: raw.kind,
        label: clampString(raw.label, 120),
        phase: raw.phase,
        thinkingTokens: Math.floor(finiteNonNeg(raw.thinkingTokens, 0)),
        responseTokens: Math.floor(finiteNonNeg(raw.responseTokens, 0)),
        tokPerSec: Math.round(finiteNonNeg(raw.tokPerSec, 0) * 10) / 10,
        startedAt,
        lastChunkAt,
        badges,
    };
    if (chatId !== undefined) entry.chatId = chatId;
    if (endedAt !== undefined) entry.endedAt = endedAt;
    if (retryAttempt !== undefined) entry.retryAttempt = retryAttempt;
    if (error !== undefined) entry.error = error;
    return entry;
}

// A button or form trigger from a chat, run in the core like a send.
function parseTriggerRequest(trigger) {
    if (!trigger || typeof trigger !== 'object') return null;
    const { kind, key, triggerId, data } = trigger;
    if (!VALID_TRIGGER_KINDS.has(kind) || typeof key !== 'string' || key.length === 0) return null;
    if (triggerId !== undefined && typeof triggerId !== 'string') return null;
    if (data !== undefined && (data === null || typeof data !== 'object' || Array.isArray(data))) return null;
    return { kind, key, ...(triggerId ? { triggerId } : {}), ...(data ? { data } : {}) };
}

function sanitizeBatchFileName(name, fallback = 'translated.po') {
    if (typeof name !== 'string') return fallback;
    const base = name.trim().split(/[\\/]/).pop() || '';
    const cleaned = base.replace(/[\r\n\0"<>:|?*]/g, '').trim();
    if (!cleaned) return fallback;
    return clampString(cleaned, 120);
}

function sanitizeBatchProgress(raw) {
    const src = raw && typeof raw === 'object' ? raw : {};
    const total = Math.floor(finiteNonNeg(src.total, 0));
    const completed = Math.floor(finiteNonNeg(src.completed, 0));
    const succeeded = Math.floor(finiteNonNeg(src.succeeded, 0));
    const failed = Math.floor(finiteNonNeg(src.failed, 0));
    const skipped = Math.floor(finiteNonNeg(src.skipped, 0));
    const out = { total, completed, succeeded, failed, skipped };
    if (typeof src.currentIndex === 'number' && Number.isInteger(src.currentIndex) && src.currentIndex >= 1) {
        out.currentIndex = src.currentIndex;
    }
    if (typeof src.currentStage === 'string' && VALID_BATCH_STAGES.has(src.currentStage)) {
        out.currentStage = src.currentStage;
    }
    return out;
}

function sanitizeBatchFailures(raw) {
    if (!Array.isArray(raw)) return [];
    const out = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const index = typeof item.index === 'number' && Number.isInteger(item.index) && item.index >= 1 ? item.index : -1;
        const stage = typeof item.stage === 'string' && VALID_BATCH_STAGES.has(item.stage) ? item.stage : null;
        const error = typeof item.error === 'string' && item.error.trim() ? clampString(item.error.trim(), 300) : '';
        if (index < 1 || !stage || !error) continue;
        out.push({ index, stage, error });
        if (out.length >= MAX_BATCH_FAILURES) break;
    }
    return out;
}

function sanitizeBatchArtifact(raw) {
    if (!raw || typeof raw !== 'object') return undefined;
    const artifactId = typeof raw.artifactId === 'string' ? raw.artifactId.trim() : '';
    if (!VALID_ARTIFACT_ID_RE.test(artifactId)) return undefined;
    const fileName = sanitizeBatchFileName(raw.fileName, 'translated.po');
    const bytes = Math.floor(finiteNonNeg(raw.bytes, 0));
    const translatedCount = Math.floor(finiteNonNeg(raw.translatedCount, 0));
    const totalCount = Math.floor(finiteNonNeg(raw.totalCount, 0));
    const partial = raw.partial === true;
    const createdAt = finiteNonNeg(raw.createdAt, Date.now());
    return { artifactId, fileName, bytes, translatedCount, totalCount, partial, createdAt };
}

function sanitizePersistedBatch(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const jobId = clampString(raw.jobId, 128).trim();
    const chaId = clampString(raw.chaId, 128).trim();
    const chatId = clampString(raw.chatId, 128).trim();
    if (!jobId || !chaId || !chatId) return null;
    if (!VALID_BATCH_KINDS.has(raw.batchKind)) return null;
    if (!VALID_BATCH_STATES.has(raw.state)) return null;
    const startedAt = finiteNonNeg(raw.startedAt, Date.now());
    const updatedAt = finiteNonNeg(raw.updatedAt, startedAt);
    const out = {
        jobId,
        chaId,
        chatId,
        batchKind: raw.batchKind,
        state: raw.state,
        startedAt,
        updatedAt,
        progress: sanitizeBatchProgress(raw.progress),
        failures: sanitizeBatchFailures(raw.failures),
    };
    if (typeof raw.endedAt === 'number' && Number.isFinite(raw.endedAt) && raw.endedAt >= 0) {
        out.endedAt = raw.endedAt;
    }
    if (typeof raw.fileName === 'string' && raw.fileName.trim()) {
        out.fileName = sanitizeBatchFileName(raw.fileName, 'file.po');
    }
    if (raw.clearMode === true) {
        out.clearMode = true;
    }
    if (typeof raw.error === 'string' && raw.error.trim()) {
        out.error = clampString(raw.error.trim(), 300);
    }
    const artifact = sanitizeBatchArtifact(raw.artifact);
    if (artifact) {
        out.artifact = artifact;
    }
    return out;
}
const PERMISSION_KEY_RE = /^[0-9a-f]{64}_[A-Za-z]+$/;
const VALID_PLUGIN_PERMISSIONS = new Set(['fetchLogs', 'db', 'dbWrite', 'mainDom', 'replacer', 'provider', 'sendChat', 'embedding', 'inlay']);
const MAX_PENDING_PERMISSIONS = 50;
const PENDING_PERMISSION_TTL_MS = 24 * 60 * 60 * 1000;

function isValidHex(str) {
    return typeof str === 'string' && str.length > 0 && str.length % 2 === 0 && /^[0-9a-fA-F]+$/.test(str);
}

function decodeFilePathHeader(header) {
    const raw = Array.isArray(header) ? header[0] : header;
    if (typeof raw !== 'string') return null;
    const trimmed = raw.trim();
    if (!isValidHex(trimmed)) return null;
    try {
        return Buffer.from(trimmed, 'hex').toString('utf-8');
    } catch {
        return null;
    }
}

function parseTimezone(value) {
    if (typeof value !== 'string' || !/^[A-Za-z][A-Za-z0-9_+\-/]{0,63}$/.test(value)) return null;
    try {
        new Intl.DateTimeFormat('en-US', { timeZone: value });
        return value;
    } catch {
        return null;
    }
}

function writeCoreKeyFile(savePath, coreKey) {
    fs.mkdirSync(savePath, { recursive: true });
    const keyPath = path.join(savePath, CORE_KEY_FILENAME);
    fs.writeFileSync(keyPath, coreKey, { mode: 0o600, encoding: 'utf-8' });
    try {
        fs.chmodSync(keyPath, 0o600);
    } catch {
        // Best-effort on filesystems where chmod is a no-op (e.g. Windows)
    }
    return keyPath;
}

function createCoreHost({ savePath, checkAuth, logger = console, getDbEtag = null, getLauncherStatus = null, refreshCoreToken = null, onTimezoneChange = null, draftStore = null, getActiveChat = null, stopCore = null, startCore = null, findReply = null, dropReply = null, sleepAfterMs = SLEEP_AFTER_MS, wakeTimeoutMs = WAKE_TIMEOUT_MS, idleReloadAfterMs = IDLE_RELOAD_AFTER_MS, idleCheckIntervalMs = IDLE_CHECK_INTERVAL_MS }) {
    if (!savePath) throw new Error('createCoreHost requires savePath');
    if (typeof checkAuth !== 'function') throw new Error('createCoreHost requires checkAuth');

    const coreKey = crypto.randomBytes(32).toString('hex');
    const coreKeyBuf = Buffer.from(coreKey, 'utf-8');
    const keyPath = writeCoreKeyFile(savePath, coreKey);
    logger.info?.(`[CoreHost] Core key written to ${keyPath}`);

    let activeCoreWs = null;
    // The page behind that connection, as named by its x-core-page header.
    let activeCorePage = null;
    const activeJobsByChat = new Map(); // chatId -> job
    const jobsById = new Map();         // jobId -> job
    const recentFinishedJobs = [];      // newest first, max MAX_RECENT_FINISHED_JOBS
    const recentChatChanges = new Map(); // latest core write per chat, no message data
    const activeRequestStatuses = new Map(); // id -> { entry, serverNow } (non-terminal only)
    const syncedEmotions = new Map();        // `${chaId}\0${chatId}` -> sanitized emotion entry (with authoritative host seq)
    const lastCoreEmotionSeqByKey = new Map(); // reset on each core WS connection
    let emotionHostSeq = 0;
    const emotionsFilePath = path.join(savePath, CORE_EMOTIONS_FILENAME);
    const batchesFilePath = path.join(savePath, CORE_BATCHES_FILENAME);
    const batchArtifactsDir = path.join(savePath, CORE_BATCH_ARTIFACTS_DIR);
    const batchRecords = new Map();          // jobId -> sanitized batch metadata (no raw input/output text)
    const ttsClips = new Map();              // clipId -> { buffer, mimeType, expiresAt, chaId, chatId, timer }
    let reconnectTimer = null;

    function loadPersistedEmotions() {
        try {
            if (!fs.existsSync(emotionsFilePath)) return;
            const raw = fs.readFileSync(emotionsFilePath, 'utf-8');
            const parsed = JSON.parse(raw);
            if (!Array.isArray(parsed)) return;
            for (const item of parsed) {
                const entry = sanitizeEmotionEntry(item);
                if (!entry) continue;
                const key = `${entry.chaId}\0${entry.chatId}`;
                syncedEmotions.delete(key);
                syncedEmotions.set(key, entry);
                if (entry.seq > emotionHostSeq) emotionHostSeq = entry.seq;
                while (syncedEmotions.size > MAX_SYNCED_EMOTIONS) {
                    const oldest = syncedEmotions.keys().next().value;
                    if (oldest === undefined) break;
                    syncedEmotions.delete(oldest);
                }
            }
        } catch (err) {
            logger.warn?.('[CoreHost] Failed to load persisted emotions:', err?.message || err);
        }
    }

    function persistEmotions() {
        try {
            const payload = JSON.stringify(Array.from(syncedEmotions.values()));
            const tmpPath = `${emotionsFilePath}.${process.pid}.${Date.now()}.tmp`;
            fs.writeFileSync(tmpPath, payload, 'utf-8');
            fs.renameSync(tmpPath, emotionsFilePath);
        } catch (err) {
            logger.warn?.('[CoreHost] Failed to persist emotions:', err?.message || err);
        }
    }

    const timezoneFilePath = path.join(savePath, CORE_TIMEZONE_FILENAME);
    let timezone = null;
    try {
        if (fs.existsSync(timezoneFilePath)) {
            timezone = parseTimezone(fs.readFileSync(timezoneFilePath, 'utf-8').trim());
        }
    } catch (err) {
        logger.warn?.('[CoreHost] Failed to load the client timezone:', err?.message || err);
    }

    // The core works in the timezone of the client that connected or sent last.
    function noteClientTimezone(req) {
        if (hasCoreKeyHeader(req)) return;
        const next = parseTimezone(req.headers['x-risu-timezone']);
        if (!next || next === timezone) return;
        timezone = next;
        try {
            fs.writeFileSync(timezoneFilePath, next, 'utf-8');
        } catch (err) {
            logger.warn?.('[CoreHost] Failed to save the client timezone:', err?.message || err);
        }
        onTimezoneChange?.();
    }

    function deleteTtsClip(clipId) {
        const clip = ttsClips.get(clipId);
        if (!clip) return;
        clearTimeout(clip.timer);
        ttsClips.delete(clipId);
    }

    function pruneTtsClips(now = Date.now()) {
        for (const [id, clip] of Array.from(ttsClips.entries())) {
            if (clip.expiresAt <= now) deleteTtsClip(id);
        }
        while (ttsClips.size > MAX_TTS_CLIPS) {
            const oldest = ttsClips.keys().next().value;
            if (oldest === undefined) break;
            deleteTtsClip(oldest);
        }
    }

    function getBatchArtifactPath(artifactId) {
        if (!VALID_ARTIFACT_ID_RE.test(artifactId)) return null;
        return path.join(batchArtifactsDir, `${artifactId}.po`);
    }

    function unlinkBatchArtifact(artifactId) {
        const artifactPath = getBatchArtifactPath(artifactId);
        if (!artifactPath) return;
        try {
            if (fs.existsSync(artifactPath)) fs.unlinkSync(artifactPath);
        } catch (err) {
            logger.warn?.('[CoreHost] Failed to remove batch artifact:', err?.message || err);
        }
    }

    function persistBatches() {
        try {
            const payload = JSON.stringify(Array.from(batchRecords.values()));
            const tmpPath = `${batchesFilePath}.${process.pid}.${Date.now()}.tmp`;
            fs.writeFileSync(tmpPath, payload, 'utf-8');
            fs.renameSync(tmpPath, batchesFilePath);
        } catch (err) {
            logger.warn?.('[CoreHost] Failed to persist batches:', err?.message || err);
        }
    }

    function pruneBatchRecords() {
        if (batchRecords.size <= MAX_PERSISTED_BATCHES) return;
        for (const [id, rec] of Array.from(batchRecords.entries())) {
            if (batchRecords.size <= MAX_PERSISTED_BATCHES) break;
            if (rec.endedAt === undefined) continue;
            batchRecords.delete(id);
            if (rec.artifact?.artifactId) {
                unlinkBatchArtifact(rec.artifact.artifactId);
            }
        }
    }

    function loadPersistedBatches() {
        let dirty = false;
        let metadataLoaded = false;
        const referencedArtifacts = new Set();
        try {
            if (!fs.existsSync(batchesFilePath)) {
                metadataLoaded = true;
            } else {
                const raw = fs.readFileSync(batchesFilePath, 'utf-8');
                const parsed = JSON.parse(raw);
                if (Array.isArray(parsed)) {
                    metadataLoaded = true;
                    for (const item of parsed) {
                        const rec = sanitizePersistedBatch(item);
                        if (!rec) continue;
                        // Never auto-restart or auto-bill unfinished batches after a server restart.
                        if (rec.state === 'queued' || rec.state === 'started') {
                            rec.state = 'error';
                            rec.endedAt = Date.now();
                            rec.updatedAt = rec.endedAt;
                            rec.error = rec.error || 'Server restarted';
                            delete rec.progress.currentIndex;
                            delete rec.progress.currentStage;
                            dirty = true;
                        }
                        if (rec.artifact?.artifactId) {
                            const artifactPath = getBatchArtifactPath(rec.artifact.artifactId);
                            if (artifactPath && fs.existsSync(artifactPath)) {
                                referencedArtifacts.add(`${rec.artifact.artifactId}.po`);
                            } else {
                                delete rec.artifact;
                                dirty = true;
                            }
                        }
                        batchRecords.delete(rec.jobId);
                        batchRecords.set(rec.jobId, rec);
                    }
                    pruneBatchRecords();
                } else {
                    logger.warn?.('[CoreHost] Persisted batches metadata is not an array; preserving existing batch artifacts.');
                }
            }
        } catch (err) {
            logger.warn?.('[CoreHost] Failed to load persisted batches; preserving existing batch artifacts:', err?.message || err);
        }
        // Clean up orphaned artifact files left behind by crashes.
        // Only prune non-temp artifacts when metadata loaded cleanly so a read/parse
        // error never wipes valid .po result files on disk.
        try {
            if (fs.existsSync(batchArtifactsDir)) {
                for (const file of fs.readdirSync(batchArtifactsDir)) {
                    if (file.endsWith('.tmp') || (metadataLoaded && !referencedArtifacts.has(file))) {
                        try { fs.unlinkSync(path.join(batchArtifactsDir, file)); } catch {}
                    }
                }
            }
        } catch (err) {
            logger.warn?.('[CoreHost] Failed to prune batch artifacts:', err?.message || err);
        }
        if (dirty) {
            persistBatches();
        }
    }

    function serializeBatch(rec) {
        return {
            jobId: rec.jobId,
            chaId: rec.chaId,
            chatId: rec.chatId,
            batchKind: rec.batchKind,
            state: rec.state,
            startedAt: rec.startedAt,
            updatedAt: rec.updatedAt,
            ...(rec.endedAt !== undefined ? { endedAt: rec.endedAt } : {}),
            ...(rec.fileName ? { fileName: rec.fileName } : {}),
            ...(rec.clearMode ? { clearMode: true } : {}),
            ...(rec.error ? { error: rec.error } : {}),
            progress: { ...rec.progress },
            failures: rec.failures.map((f) => ({ ...f })),
            ...(rec.artifact ? { artifact: { ...rec.artifact } } : {}),
        };
    }

    loadPersistedEmotions();
    loadPersistedBatches();
    const sseClients = new Set();       // connected SSE response streams
    const sseGzip = new WeakMap();      // response -> its compressor, when the client takes gzip
    let ssePingTimer = null;
    const pendingPreviews = new Map();  // requestId -> { resolve, reject, timer }
    const pendingPermissions = new Map(); // key -> { key, pluginName, permission, at }
    const pendingCoreAlerts = new Map(); // alertId -> dialog a script in the core is waiting on
    const nativeDialogs = new Map();   // alertId -> answers a browser dialog of a plugin window
    let outage = null;                 // what the clients were told about a Chromium that went down
    const pluginUiTickets = new Map(); // ticket -> expiresAt
    let lastUsedAt = Date.now();
    let usedSinceIdleReload = false;
    let lastActiveAt = Date.now();     // when the last connection, reply or plugin request ended
    let asleep = false;                // stopped on purpose, until someone comes back
    let waking = null;                 // resolves once the started core is connected, or in time
    let wakeDone = null;
    let activePhoneWs = null;          // newest phone connection wins

    function isPhoneConnected() {
        return !!(activePhoneWs && activePhoneWs.readyState === activePhoneWs.OPEN);
    }

    function noteUse() {
        lastUsedAt = lastActiveAt = Date.now();
        usedSinceIdleReload = true;
    }

    function hasNoWork() {
        return isCoreConnected() && jobsById.size === 0 && activeRequestStatuses.size === 0 &&
            pendingPreviews.size === 0 && pendingCoreAlerts.size === 0;
    }

    function isIdleReloadDue() {
        return usedSinceIdleReload && Date.now() - lastUsedAt >= idleReloadAfterMs && hasNoWork();
    }

    function isSleepDue() {
        return !!stopCore && sseClients.size === 0 && !isPhoneConnected() &&
            Date.now() - lastActiveAt >= sleepAfterMs && hasNoWork();
    }

    // The core answered that nothing works there either and its edits are saved.
    function handleCoreIdle(sinceWorkMs) {
        if (Number.isFinite(sinceWorkMs)) lastActiveAt = Math.max(lastActiveAt, Date.now() - sinceWorkMs);
        if (isSleepDue() && stopCore()) {
            asleep = true;
            logger.info?.('[CoreHost] Core stopped: nobody was connected for a while');
            return;
        }
        void reloadIdleCore();
    }

    function wakeCore() {
        if (!asleep) return;
        asleep = false;
        lastActiveAt = Date.now();
        logger.info?.('[CoreHost] Starting the core again');
        waking = new Promise((resolve) => {
            const timer = setTimeout(() => wakeDone?.(), wakeTimeoutMs);
            timer.unref();
            wakeDone = () => {
                clearTimeout(timer);
                waking = wakeDone = null;
                resolve();
            };
        });
        startCore?.();
    }

    // Requests that need the core start it when it sleeps, and wait for it.
    async function coreReady() {
        wakeCore();
        if (waking) await waking;
        return isCoreConnected();
    }

    // `discard`: its data is outdated, so it reloads at once without saving.
    async function reloadCorePage({ discard = false, page = null } = {}) {
        // Without a fresh token the reloaded core cannot sign in.
        if (refreshCoreToken && !await refreshCoreToken()) return false;
        if (page && page !== activeCorePage) return false;
        return sendToCore({ type: 'reload-page', ...(discard ? { discard } : {}) });
    }

    // The core answered that its plugins are not working on anything either.
    // Its open chat comes back with the active-chat message after it reconnects.
    async function reloadIdleCore() {
        if (!isIdleReloadDue()) return;
        usedSinceIdleReload = false;
        if (await reloadCorePage()) {
            logger.info?.('[CoreHost] Reloading the core page: no client was used for a while');
        } else {
            usedSinceIdleReload = true;
        }
    }

    // Core -> phone. With no phone connected the message is dropped: what a
    // plugin shows while nobody is looking is not kept for later.
    function sendToPhone(payload) {
        if (!isPhoneConnected()) return false;
        try {
            activePhoneWs.send(JSON.stringify(payload));
            return true;
        } catch {
            return false;
        }
    }

    // With no phone connected a script's dialog is closed with an empty answer.
    function dropPendingCoreAlerts() {
        for (const alertId of pendingCoreAlerts.keys()) answerCoreAlert(alertId, '');
        pendingCoreAlerts.clear();
    }

    function answerCoreAlert(alertId, answer) {
        const dialog = nativeDialogs.get(alertId);
        if (!dialog) return sendToCore({ type: 'core-alert-answer', alertId, answer });
        nativeDialogs.delete(alertId);
        dialog(answer);
    }

    // A browser dialog of a plugin window. Null: nobody is there to answer it.
    function askDialog({ type, message, defaultPrompt }) {
        if (sseClients.size === 0 || !['alert', 'confirm', 'prompt'].includes(type)) return Promise.resolve(null);
        const alertId = crypto.randomUUID();
        const payload = { type: 'core-alert', alertId, alert: { type: `native-${type}`, msg: message, defaultPrompt }, wait: true };
        return new Promise((resolve) => {
            nativeDialogs.set(alertId, (answer) => {
                try {
                    const parsed = JSON.parse(answer);
                    resolve({ accept: parsed?.accept === true, text: typeof parsed?.text === 'string' ? parsed.text : '' });
                } catch {
                    resolve(null);
                }
            });
            pendingCoreAlerts.set(alertId, payload);
            broadcastSse(payload);
        });
    }

    // Tells the clients that the server's Chromium went down or came back.
    function noteOutage(kind) {
        outage = { type: 'core-outage', state: outage ? 'failing' : kind };
        broadcastSse(outage);
    }

    // The provider's reply goes on (or is kept) in this server when Chromium
    // dies, so the next core can take it over instead of asking again.
    function findJobReply(job) {
        if (!findReply || !RESUMABLE_MODES.has(job.mode) || (job.resumed ?? 0) >= 2) return null;
        try {
            const reply = findReply(job.chatId, job.startedAt);
            // The part before an automatic continuation was only in the core.
            return reply && (!reply.isContinue || job.mode === 'continue' || job.continueInput) ? reply : null;
        } catch (err) {
            logger.warn?.('[CoreHost] Could not look for a kept reply:', err?.message || err);
            return null;
        }
    }

    function interruptJob(job, reason) {
        const reply = findJobReply(job);
        // Left running, it would refuse the next message of this chat.
        if (reply?.status === 'running') {
            try { dropReply?.(reply.id); } catch { /* it ends by itself */ }
        }
        finishJob(job, reason === 'aborted' ? 'aborted' : 'error', reason === 'aborted' ? undefined : reason);
    }

    // Ends what a lost core was doing, except replies the next one can finish.
    function endLostJobs(lostAt) {
        const wait = Date.now() - lostAt < REPLY_TAKEOVER_MS;
        for (const job of Array.from(jobsById.values())) {
            if (wait && findJobReply(job)) job.awaitingCore = true;
            else interruptJob(job, 'Core disconnected');
        }
        clearActiveRequestStatuses();
        if (jobsById.size) {
            reconnectTimer = setTimeout(() => endLostJobs(lostAt), CORE_RECONNECT_GRACE_MS);
            reconnectTimer.unref();
        }
    }

    function resumeJobs(jobs) {
        for (const { job, reply } of jobs) {
            job.resumed = (job.resumed ?? 0) + 1;
            delete job.awaitingCore;
            delete job.streamText;
            sendToCore({
                type: 'send', jobId: job.jobId, chaId: job.chaId, chatId: job.chatId, mode: job.mode, text: '',
                resumeReply: reply.id, ...(job.continueInput ? { continueInput: true } : {}),
            });
            broadcastSse({ type: 'core-outage', state: 'resuming' });
        }
    }

    function notifySseClients() {
        sendToCore({ type: 'sse-clients', count: sseClients.size });
    }

    function removeSseClient(res) {
        const removed = sseClients.delete(res);
        if (removed) {
            lastActiveAt = Date.now();
            notifySseClients();
        }
        if (sseClients.size === 0) dropPendingCoreAlerts();
        if (sseClients.size === 0 && ssePingTimer) {
            clearInterval(ssePingTimer);
            ssePingTimer = null;
        }
    }

    function ensureSsePingTimer() {
        if (ssePingTimer) return;
        ssePingTimer = setInterval(() => {
            for (const res of Array.from(sseClients)) {
                try {
                    writeSse(res, ': ping\n\n');
                } catch {
                    removeSseClient(res);
                }
            }
        }, SSE_PING_INTERVAL_MS);
    }

    // Events are compressed as one stream, each flushed so it arrives at once.
    function compressSse(req, res) {
        if (!/\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) return;
        res.setHeader('Content-Encoding', 'gzip');
        const gzip = zlib.createGzip();
        gzip.on('data', (chunk) => { if (!res.writableEnded && !res.destroyed) res.write(chunk); });
        gzip.on('error', () => removeSseClient(res));
        res.once('close', () => gzip.close());
        sseGzip.set(res, gzip);
    }

    function writeSse(res, frame) {
        const gzip = sseGzip.get(res);
        if (gzip) {
            gzip.write(frame);
            gzip.flush(zlib.constants.Z_SYNC_FLUSH);
            return;
        }
        res.write(frame);
        res.flush?.();
    }

    function writeSseEvent(res, payload) {
        const frame = `data: ${JSON.stringify(payload)}\n\n`;
        try {
            writeSse(res, frame);
        } catch {
            removeSseClient(res);
        }
    }

    function broadcastSse(payload) {
        if (sseClients.size === 0) return;
        const frame = `data: ${JSON.stringify(payload)}\n\n`;
        for (const res of Array.from(sseClients)) {
            try {
                writeSse(res, frame);
            } catch {
                removeSseClient(res);
            }
        }
    }

    function jobEventPayload(job, completion = null) {
        const out = {
            type: 'job',
            jobId: job.jobId,
            chaId: job.chaId,
            chatId: job.chatId,
            mode: job.mode,
            state: job.state,
        };
        if (job.manualTrigger) out.manualTrigger = true;
        if (job.stage !== undefined) out.stage = job.stage;
        if (job.error !== undefined) out.error = job.error;
        if (job.reloadDisplay) out.reloadDisplay = true;
        if (job.revision) out.revision = job.revision;
        if (job.state === 'done' && job.mode !== 'trigger' && completion) {
            if (completion.generated === true) {
                out.generated = true;
                out.elapsedMs = completion.elapsedMs;
                out.character = completion.character;
            }
            if (completion.translated === true) out.translated = true;
            if (completion.translationError) out.translationError = completion.translationError;
            if (Array.isArray(completion.failedTranslationMessageIds) && completion.failedTranslationMessageIds.length > 0) {
                out.failedTranslationMessageIds = completion.failedTranslationMessageIds;
            }
            if (completion.displayError) out.displayError = completion.displayError;
            if (completion.emotionError) out.emotionError = completion.emotionError;
            if (completion.ttsError) out.ttsError = completion.ttsError;
            if (completion.suggestError) out.suggestError = completion.suggestError;
        }
        return out;
    }

    function clearActiveRequestStatuses() {
        if (activeRequestStatuses.size === 0) return;
        activeRequestStatuses.clear();
        broadcastSse({ type: 'request-status', cleared: true, serverNow: Date.now() });
    }

    function isValidCoreKey(candidate) {
        if (typeof candidate !== 'string' || candidate.length === 0) return false;
        const candBuf = Buffer.from(candidate, 'utf-8');
        if (candBuf.byteLength !== coreKeyBuf.byteLength) return false;
        return crypto.timingSafeEqual(candBuf, coreKeyBuf);
    }

    // Core pages seen since the server started, by the id each load gives
    // itself, and whether the data was replaced after it loaded.
    const corePages = new Map();

    function corePageId(req) {
        const header = req.headers?.['x-core-page'];
        return typeof header === 'string' && header && isCoreRequest(req) ? header : null;
    }

    function noteCorePage(req) {
        const id = corePageId(req);
        if (id && !corePages.has(id)) corePages.set(id, false);
    }

    function isStaleCorePage(req) {
        const id = corePageId(req);
        if (!id || !corePages.get(id)) return false;
        // Its reload did not come through (or not yet): ask again.
        reloadStalePage();
        return true;
    }

    /** The data was replaced: the pages known so far must not save anymore. */
    function reloadStaleCore() {
        for (const id of corePages.keys()) corePages.set(id, true);
        reloadStalePage();
    }

    // A late save of a page that is already gone must not restart its
    // successor, and one just loaded can be stale too (a second restore).
    let staleReload = null;
    function reloadStalePage() {
        const page = activeCorePage;
        if (!page || !corePages.get(page) || staleReload?.page === page) return;
        const reload = staleReload = { page };
        const release = () => { if (staleReload === reload) staleReload = null; };
        void reloadCorePage({ discard: true, page }).then((sent) => {
            // Not delivered: the page is told again when it connects or saves.
            if (sent) setTimeout(release, 3000).unref();
            else release();
        }, (err) => {
            release();
            logger.warn?.('[CoreHost] Could not reload the core after a restore:', err?.message || err);
        });
    }

    function isChatBusy(chatId) {
        return activeJobsByChat.has(chatId);
    }

    function hasCoreKeyHeader(req) {
        return req.headers['x-core-key'] !== undefined;
    }

    function isCoreRequest(req) {
        const header = req.headers['x-core-key'];
        const val = Array.isArray(header) ? header[0] : header;
        return isValidCoreKey(val);
    }

    function getRequestOrigin(req) {
        if (isCoreRequest(req)) return 'core';
        const header = req.headers?.['x-session-id'];
        const val = Array.isArray(header) ? header[0] : header;
        return typeof val === 'string' && val.length > 0 ? val : 'unknown';
    }

    function isRootDbWriteRequest(req) {
        if (req.path === '/api/write' || req.path === '/api/remove') {
            const key = decodeFilePathHeader(req.headers['file-path']);
            return key === ROOT_DB_KEY;
        }
        return false;
    }

    function isCoreConnected() {
        return !!(activeCoreWs && activeCoreWs.readyState === activeCoreWs.OPEN);
    }

    function serializeJob(job) {
        const out = {
            jobId: job.jobId,
            chaId: job.chaId,
            chatId: job.chatId,
            mode: job.mode,
            state: job.state,
            startedAt: job.startedAt,
        };
        if (job.manualTrigger) out.manualTrigger = true;
        if (job.savedSubmissionId) out.savedSubmissionId = job.savedSubmissionId;
        if (job.stage !== undefined && job.endedAt === undefined) out.stage = job.stage;
        if (job.endedAt !== undefined) out.endedAt = job.endedAt;
        if (job.error !== undefined) out.error = job.error;
        if (Array.isArray(job.failedTranslationMessageIds) && job.failedTranslationMessageIds.length > 0) {
            out.failedTranslationMessageIds = job.failedTranslationMessageIds;
        }
        return out;
    }

    function finishJob(job, state, error, completion = null) {
        if (!job || job.endedAt !== undefined) return;
        if (job.mode === 'trigger' && state === 'done') acknowledgeSubmission(job);
        job.triggerReply?.(state, error);
        job.inputReply?.(error || 'Message was not saved', state === 'aborted');
        job.state = state;
        job.endedAt = Date.now();
        delete job.streamText;
        if (typeof error === 'string' && error.length > 0) {
            job.error = error;
        }
        if (activeJobsByChat.get(job.chatId)?.jobId === job.jobId) {
            activeJobsByChat.delete(job.chatId);
        }
        jobsById.delete(job.jobId);
        noteUse();
        recentFinishedJobs.unshift(job);
        if (recentFinishedJobs.length > MAX_RECENT_FINISHED_JOBS) {
            recentFinishedJobs.length = MAX_RECENT_FINISHED_JOBS;
        }
        broadcastSse(jobEventPayload(job, completion));
        if (job.mode === 'batch') {
            const rec = batchRecords.get(job.jobId);
            if (rec) {
                rec.state = state;
                rec.endedAt = job.endedAt;
                rec.updatedAt = job.endedAt;
                delete rec.progress.currentIndex;
                delete rec.progress.currentStage;
                if (typeof job.error === 'string' && job.error.length > 0) {
                    rec.error = clampString(job.error, 300);
                }
                if (state !== 'done' && rec.progress.total > rec.progress.completed) {
                    const remaining = rec.progress.total - rec.progress.completed;
                    if (rec.progress.skipped < remaining) {
                        rec.progress.skipped = remaining;
                    }
                }
                if (rec.artifact && rec.artifact.translatedCount < rec.artifact.totalCount) {
                    rec.artifact.partial = true;
                }
                pruneBatchRecords();
                persistBatches();
                broadcastSse({ type: 'batch', batch: serializeBatch(rec) });
            }
        }
    }

    function sendToCore(payload) {
        if (!isCoreConnected()) return false;
        try {
            activeCoreWs.send(JSON.stringify(payload));
            return true;
        } catch (err) {
            logger.error?.('[CoreHost] Failed to send message to core:', err);
            return false;
        }
    }

    function notifyActiveChat() {
        if (!getActiveChat || !isCoreConnected()) return;
        try {
            const raw = getActiveChat();
            const target = raw ? JSON.parse(Buffer.from(raw).toString('utf8')) : null;
            if (target !== null && (typeof target.chaId !== 'string' || typeof target.chatId !== 'string')) {
                throw new Error('Invalid active chat');
            }
            sendToCore({ type: 'active-chat', target: target && { chaId: target.chaId, chatId: target.chatId } });
        } catch (err) {
            logger.error?.('[CoreHost] Could not read active chat:', err);
        }
    }

    // A client wrote the whole root DB instead of a patch. No patch to forward
    // exists, so the core loads the new revision, as after a missed one.
    function notifyDbReplaced(etag) {
        if (typeof etag === 'string' && etag) sendToCore({ type: 'db-etag', etag });
    }

    function broadcastDbEvent(payload, originTag) {
        if (!payload || typeof payload !== 'object') return;
        const origin = typeof originTag === 'string' && originTag.length > 0
            ? originTag
            : (typeof payload.origin === 'string' && payload.origin.length > 0 ? payload.origin : 'unknown');
        const event = { ...payload, origin };
        if (event.type === 'chat-updated' && event.chatId) {
            recentChatChanges.delete(event.chatId);
            if (origin === 'core') {
                event.revision = crypto.randomUUID();
                const job = activeJobsByChat.get(event.chatId);
                if (job) {
                    job.revision = event.revision;
                    // The saved chat has this reply now. Sent again to a page
                    // that reconnects, the preview would show it twice.
                    delete job.streamText;
                    delete job.streamComplete;
                }
                recentChatChanges.set(event.chatId, event);
                if (recentChatChanges.size > MAX_RECENT_FINISHED_JOBS) {
                    recentChatChanges.delete(recentChatChanges.keys().next().value);
                }
            }
        }
        broadcastSse(event);
        if (origin !== 'core') {
            sendToCore(event);
        }
    }

    function rejectAllPendingPreviews(reason) {
        for (const [requestId, pending] of Array.from(pendingPreviews.entries())) {
            pendingPreviews.delete(requestId);
            clearTimeout(pending.timer);
            pending.reject(new Error(reason));
        }
    }

    function prunePendingPermissions(now = Date.now()) {
        for (const [key, entry] of pendingPermissions) {
            if (now - entry.at > PENDING_PERMISSION_TTL_MS) {
                pendingPermissions.delete(key);
            }
        }
        while (pendingPermissions.size > MAX_PENDING_PERMISSIONS) {
            const oldestKey = pendingPermissions.keys().next().value;
            if (oldestKey === undefined) break;
            pendingPermissions.delete(oldestKey);
        }
    }

    // Independent of the HTTP response: the phone may already be gone.
    function acknowledgeSubmission(job) {
        if (draftStore && job.submissionId) {
            const key = `drafts/${job.chaId}/${job.chatId}`;
            try {
                const bytes = draftStore.get(key);
                if (bytes && JSON.parse(Buffer.from(bytes).toString('utf8'))?.submissionId === job.submissionId) {
                    draftStore.remove(key);
                }
            } catch (err) {
                logger.warn?.('[CoreHost] Could not clear submitted draft:', err);
            }
            job.savedSubmissionId = job.submissionId;
            delete job.submissionId;
            // A reconnected composer has no outstanding HTTP request.
            broadcastSse({ type: 'input-saved', submissionId: job.savedSubmissionId });
        }
    }

    function handleCoreMessage(msg) {
        if (!msg || typeof msg !== 'object') return;
        if (msg.type === 'input-saved') {
            const job = jobsById.get(msg.jobId);
            if (!job) return;
            acknowledgeSubmission(job);
            job.inputReply?.();
            return;
        }
        if (msg.type === 'pui') {
            sendToPhone(msg);
            return;
        }
        if (msg.type === 'idle') {
            handleCoreIdle(msg.sinceWorkMs);
            return;
        }
        if (msg.type === 'job') {
            const { jobId, state, error, reloadDisplay } = msg;
            if (typeof jobId !== 'string') return;
            const job = jobsById.get(jobId);
            if (!job) return;

            if (state === 'started') {
                if (job.state === 'queued') {
                    job.state = 'started';
                }
                if (job.mode === 'batch') {
                    const rec = batchRecords.get(jobId);
                    if (rec) {
                        rec.state = 'started';
                        rec.updatedAt = Date.now();
                        if (msg.progress) rec.progress = sanitizeBatchProgress(msg.progress);
                        if (Array.isArray(msg.failures)) rec.failures = sanitizeBatchFailures(msg.failures);
                        persistBatches();
                        broadcastSse({ type: 'batch', batch: serializeBatch(rec) });
                    }
                }
                broadcastSse(jobEventPayload(job));
            } else if (state === 'done' || state === 'error' || state === 'aborted') {
                if (reloadDisplay === true) job.reloadDisplay = true;
                if (job.mode === 'batch') {
                    const rec = batchRecords.get(jobId);
                    if (rec) {
                        if (msg.progress) rec.progress = sanitizeBatchProgress(msg.progress);
                        if (Array.isArray(msg.failures)) rec.failures = sanitizeBatchFailures(msg.failures);
                    }
                }
                let completion = null;
                if (state === 'done' && job.mode !== 'trigger' && job.mode !== 'batch') {
                    const failedTranslationMessageIds = sanitizeStringArray(msg.failedTranslationMessageIds, 20, 128);
                    const translationError = typeof msg.translationError === 'string' && msg.translationError.trim()
                        ? clampString(msg.translationError.trim(), 300)
                        : undefined;
                    const displayError = typeof msg.displayError === 'string' ? clampString(msg.displayError.trim(), 300) : undefined;
                    const emotionError = typeof msg.emotionError === 'string' && msg.emotionError.trim()
                        ? clampString(msg.emotionError.trim(), 300)
                        : undefined;
                    const ttsError = typeof msg.ttsError === 'string' && msg.ttsError.trim()
                        ? clampString(msg.ttsError.trim(), 300)
                        : undefined;
                    const suggestError = typeof msg.suggestError === 'string' && msg.suggestError.trim()
                        ? clampString(msg.suggestError.trim(), 300)
                        : undefined;
                    const translated = msg.translated === true;
                    if (failedTranslationMessageIds.length > 0) {
                        job.failedTranslationMessageIds = failedTranslationMessageIds;
                    }
                    if (
                        msg.generated === true ||
                        translated ||
                        translationError ||
                        failedTranslationMessageIds.length > 0 ||
                        displayError ||
                        emotionError ||
                        ttsError ||
                        suggestError
                    ) {
                        completion = {
                            ...(msg.generated === true ? {
                                generated: true,
                                elapsedMs: typeof msg.elapsedMs === 'number' && Number.isFinite(msg.elapsedMs) && msg.elapsedMs >= 0
                                    ? Math.round(msg.elapsedMs)
                                    : Math.max(0, Date.now() - job.startedAt),
                                character: typeof msg.character === 'string' ? clampString(msg.character, 120) : '',
                            } : {}),
                            ...(translated ? { translated: true } : {}),
                            ...(translationError ? { translationError } : {}),
                            ...(failedTranslationMessageIds.length > 0 ? { failedTranslationMessageIds } : {}),
                            ...(displayError ? { displayError } : {}),
                            ...(emotionError ? { emotionError } : {}),
                            ...(ttsError ? { ttsError } : {}),
                            ...(suggestError ? { suggestError } : {}),
                        };
                    }
                }
                finishJob(job, state, error, completion);
            }
            return;
        }
        if (msg.type === 'batch-progress') {
            const jobId = typeof msg.jobId === 'string' ? msg.jobId : '';
            if (!jobId) return;
            const job = jobsById.get(jobId);
            const rec = batchRecords.get(jobId);
            if (!job || job.mode !== 'batch' || !rec || rec.endedAt !== undefined) return;
            if (rec.state === 'queued') rec.state = 'started';
            rec.progress = sanitizeBatchProgress(msg.progress);
            if (Array.isArray(msg.failures)) {
                rec.failures = sanitizeBatchFailures(msg.failures);
            }
            rec.updatedAt = Date.now();
            persistBatches();
            broadcastSse({ type: 'batch', batch: serializeBatch(rec) });
            return;
        }
        if (msg.type === 'emotion') {
            const entry = sanitizeEmotionEntry(msg);
            if (!entry) return;
            const key = `${entry.chaId}\0${entry.chatId}`;
            const lastCoreSeq = lastCoreEmotionSeqByKey.get(key) ?? 0;
            if (entry.seq <= lastCoreSeq) return;
            lastCoreEmotionSeqByKey.set(key, entry.seq);
            const existing = syncedEmotions.get(key);
            if (
                existing &&
                existing.viewScreen === entry.viewScreen &&
                emotionHistoriesEqual(existing.history, entry.history)
            ) {
                return;
            }
            const stored = {
                ...entry,
                seq: ++emotionHostSeq,
            };
            syncedEmotions.delete(key);
            syncedEmotions.set(key, stored);
            while (syncedEmotions.size > MAX_SYNCED_EMOTIONS) {
                const oldest = syncedEmotions.keys().next().value;
                if (oldest === undefined) break;
                syncedEmotions.delete(oldest);
            }
            persistEmotions();
            broadcastSse({ type: 'emotion', ...stored });
            return;
        }
        if (msg.type === 'tts') {
            const id = clampString(msg.id, 128).trim();
            const chaId = clampString(msg.chaId, 128).trim();
            const chatId = clampString(msg.chatId, 128).trim();
            if (!id || !chaId || !chatId) return;
            const asked = msg.asked === true ? { asked: true } : {};
            // Live-only: never retain or replay auto TTS when no device is connected.
            if (sseClients.size === 0) {
                if (msg.kind === 'audio' && typeof msg.clipId === 'string') {
                    deleteTtsClip(msg.clipId);
                }
                return;
            }
            if (msg.kind === 'device') {
                if (!VALID_TTS_DEVICE_MODES.has(msg.ttsMode)) return;
                const text = clampString(msg.text, 8000).trim();
                if (!text) return;
                const voice = typeof msg.voice === 'string' && msg.voice.trim()
                    ? clampString(msg.voice.trim(), 200)
                    : undefined;
                broadcastSse({
                    type: 'tts',
                    id,
                    kind: 'device',
                    chaId,
                    chatId,
                    ttsMode: msg.ttsMode,
                    text,
                    ...(voice ? { voice } : {}),
                    ...asked,
                });
                return;
            }
            if (msg.kind === 'audio') {
                const clipId = typeof msg.clipId === 'string' ? msg.clipId.trim() : '';
                if (!VALID_CLIP_ID_RE.test(clipId)) return;
                pruneTtsClips();
                const clip = ttsClips.get(clipId);
                if (!clip || clip.chaId !== chaId || clip.chatId !== chatId) return;
                const ttsMode = clampString(msg.ttsMode, 40).trim();
                const volume = typeof msg.volume === 'number' && Number.isFinite(msg.volume) && msg.volume >= 0
                    ? Math.min(4, msg.volume)
                    : undefined;
                broadcastSse({
                    type: 'tts',
                    id,
                    kind: 'audio',
                    chaId,
                    chatId,
                    ttsMode,
                    audioUrl: `/api/core/tts/${clipId}`,
                    mimeType: clip.mimeType,
                    ...(volume !== undefined ? { volume } : {}),
                    ...asked,
                });
                return;
            }
            return;
        }
        if (msg.type === 'request-status') {
            const receivedAt = Date.now();
            const serverNow = typeof msg.serverNow === 'number' && Number.isFinite(msg.serverNow)
                ? msg.serverNow
                : receivedAt;
            if (typeof msg.removed === 'string') {
                const removed = clampString(msg.removed, 128).trim();
                if (!removed) return;
                activeRequestStatuses.delete(removed);
                broadcastSse({ type: 'request-status', removed, serverNow });
                return;
            }
            const entry = sanitizeRequestStatusEntry(msg.entry);
            if (!entry) return;
            if (isTerminalRequestStatusPhase(entry.phase)) {
                activeRequestStatuses.delete(entry.id);
            } else {
                activeRequestStatuses.delete(entry.id);
                activeRequestStatuses.set(entry.id, { entry, baseServerNow: serverNow, receivedAt });
                while (activeRequestStatuses.size > MAX_ACTIVE_REQUEST_STATUSES) {
                    const oldest = activeRequestStatuses.keys().next().value;
                    if (oldest === undefined) break;
                    activeRequestStatuses.delete(oldest);
                }
            }
            broadcastSse({ type: 'request-status', entry, serverNow });
            return;
        }
        if (msg.type === 'stage') {
            const { jobId, stage } = msg;
            if (typeof jobId !== 'string' || !Number.isInteger(stage) || stage < 1 || stage > 4) return;
            const job = jobsById.get(jobId);
            if (!job || job.stage === stage) return;
            job.stage = stage;
            // Rides on the job event so a reconnecting phone gets it with the job.
            broadcastSse(jobEventPayload(job));
            return;
        }
        if (msg.type === 'stream') {
            const { jobId, chaId, chatId, text } = msg;
            if (
                typeof jobId !== 'string' ||
                typeof chaId !== 'string' ||
                typeof chatId !== 'string' ||
                typeof text !== 'string'
            ) {
                return;
            }
            const job = jobsById.get(jobId);
            if (!job) return;
            let update = streamUpdate(job.streamText, text);
            const complete = msg.complete === true;
            // The text can stay the same when the reply turns out to be complete.
            if (!update && complete !== !!job.streamComplete) update = { from: text.length, append: '' };
            job.streamText = text;
            job.streamComplete = complete;
            if (job.mode === 'continue' && msg.separateContinuation === true) job.separateContinuation = true;
            if (msg.continuesInput === true) job.continuesInput = true;
            if (update) broadcastSse({
                type: 'stream', jobId, chaId, chatId, ...update,
                ...(job.separateContinuation ? { separateContinuation: true } : {}),
                ...(job.continuesInput ? { continuesInput: true } : {}),
                ...(complete ? { complete: true } : {}),
            });
            return;
        }
        if (msg.type === 'preview-result') {
            const { requestId, ok, prompt, error } = msg;
            if (typeof requestId !== 'string') return;
            const pending = pendingPreviews.get(requestId);
            if (!pending) return;
            pendingPreviews.delete(requestId);
            clearTimeout(pending.timer);
            pending.resolve({
                ok: !!ok,
                prompt,
                error: typeof error === 'string' ? error : undefined,
            });
            return;
        }
        if (msg.type === 'permission-request') {
            const { key, pluginName, permission } = msg;
            if (
                typeof key !== 'string' || !PERMISSION_KEY_RE.test(key) ||
                typeof pluginName !== 'string' || pluginName.length < 1 || pluginName.length > 200 ||
                typeof permission !== 'string' || !VALID_PLUGIN_PERMISSIONS.has(permission) ||
                !key.endsWith(`_${permission}`)
            ) {
                return;
            }
            const now = Date.now();
            prunePendingPermissions(now);
            const existing = pendingPermissions.get(key);
            if (existing) {
                pendingPermissions.delete(key);
                existing.at = now;
                pendingPermissions.set(key, existing);
                return;
            }
            pendingPermissions.set(key, { key, pluginName, permission, at: now });
            prunePendingPermissions(now);
            broadcastSse({ type: 'permission-request', key, pluginName, permission });
            return;
        }
        // Dialogs (alertInput and the like) of a chat trigger run in the core:
        // the phone shows them and answers; ones waiting stay until answered.
        if (msg.type === 'core-alert') {
            const { alertId, alert, wait } = msg;
            if (typeof alertId !== 'string' || !alert || typeof alert !== 'object' || typeof alert.type !== 'string') return;
            const payload = { type: 'core-alert', alertId, alert, wait: wait === true };
            if (sseClients.size === 0) {
                if (payload.wait) sendToCore({ type: 'core-alert-answer', alertId, answer: '' });
                return;
            }
            if (payload.wait) pendingCoreAlerts.set(alertId, payload);
            broadcastSse(payload);
            return;
        }
        if (msg.type === 'core-alert-resolved') {
            if (typeof msg.alertId !== 'string') return;
            if (pendingCoreAlerts.delete(msg.alertId)) broadcastSse({ type: 'core-alert-resolved', alertId: msg.alertId });
            return;
        }
        if (msg.type === 'permission-resolved') {
            const { key } = msg;
            if (typeof key !== 'string' || !PERMISSION_KEY_RE.test(key)) return;
            if (!pendingPermissions.delete(key)) return;
            broadcastSse({ type: 'permission-resolved', key });
            return;
        }
    }

    function attachRoutes(app) {
        const jsonParser = express.json({ limit: '4mb' });

        app.post('/api/core/send', jsonParser, async (req, res) => {
            if (!await checkAuth(req, res)) return;
            noteClientTimezone(req);

            const { chaId, chatId, text, mode } = req.body ?? {};
            const resolvedMode = mode === undefined ? 'send' : mode;
            if (!VALID_SEND_MODES.has(resolvedMode)) {
                return res.status(400).json({ error: "mode must be 'send', 'reroll', 'continue', 'trigger', or 'suggest'" });
            }
            const trigger = resolvedMode === 'trigger' ? parseTriggerRequest(req.body?.trigger) : null;
            if (resolvedMode === 'trigger' && !trigger) {
                return res.status(400).json({ error: "trigger needs kind ('button', 'form' or 'manual') and key" });
            }
            if (
                typeof chaId !== 'string' || chaId.length === 0 ||
                typeof chatId !== 'string' || chatId.length === 0 ||
                (resolvedMode === 'send' && typeof text !== 'string')
            ) {
                return res.status(400).json({ error: 'chaId, chatId (non-empty strings) and text (string, when mode is send) are required' });
            }

            if (!await coreReady()) {
                return res.status(503).json({ error: 'Core is not connected' });
            }

            const existing = activeJobsByChat.get(chatId);
            if (existing) {
                return res.status(409).json({ error: 'A job is already in progress for this chat', jobId: existing.jobId });
            }

            const jobId = crypto.randomUUID();
            const job = {
                jobId,
                chaId,
                chatId,
                mode: resolvedMode,
                ...(trigger?.kind === 'manual' ? { manualTrigger: true } : {}),
                ...(resolvedMode === 'send' && req.body.continueInput === true && text ? { continueInput: true } : {}),
                state: 'queued',
                startedAt: Date.now(),
            };
            activeJobsByChat.set(chatId, job);
            jobsById.set(jobId, job);

            const sent = sendToCore({
                type: 'send',
                jobId,
                chaId,
                chatId,
                mode: resolvedMode,
                text: resolvedMode === 'send' ? text : '',
                ...(resolvedMode === 'send' && req.body.pluginSend === true && isCoreRequest(req) ? { pluginSend: true } : {}),
                ...(job.continueInput ? { continueInput: true } : {}),
                ...(trigger ? { trigger } : {}),
            });
            if (!sent) {
                activeJobsByChat.delete(chatId);
                jobsById.delete(jobId);
                return res.status(503).json({ error: 'Failed to dispatch job to core' });
            }

            broadcastSse(jobEventPayload(job));
            if (resolvedMode === 'trigger') {
                if (typeof req.body.submissionId === 'string' && req.body.submissionId.length === 36) {
                    job.submissionId = req.body.submissionId;
                }
                if (req.body.waitForTrigger === true) {
                    job.triggerReply = (state, error) => {
                        delete job.triggerReply;
                        if (res.destroyed) return;
                        if (state === 'done') res.json({ jobId, state });
                        else res.status(409).json({ jobId, state, error: error || 'Trigger interrupted' });
                    };
                    res.once('close', () => { delete job.triggerReply; });
                    return;
                }
            }
            // Only the composer needs confirmation before discarding its draft.
            // Losing the HTTP connection never cancels the dispatched job.
            if (req.body.waitForInput === true && resolvedMode === 'send' && text) {
                if (typeof req.body.submissionId === 'string' && req.body.submissionId.length === 36) {
                    job.submissionId = req.body.submissionId;
                }
                job.inputReply = (error, aborted) => {
                    delete job.inputReply;
                    if (res.destroyed) return;
                    if (aborted) res.status(409).json({ jobId, state: 'aborted', error });
                    else if (error) res.status(503).json({ jobId, error });
                    else res.json({ jobId });
                };
                res.once('close', () => { delete job.inputReply; });
                return;
            }
            return res.json({ jobId });
        });

        app.post('/api/core/stop', jsonParser, async (req, res) => {
            if (!await checkAuth(req, res)) return;

            const { chatId } = req.body ?? {};
            if (typeof chatId !== 'string' || chatId.length === 0) {
                return res.status(400).json({ error: 'chatId (non-empty string) is required' });
            }

            const job = activeJobsByChat.get(chatId);
            if (!job) {
                return res.status(404).json({ error: 'No active job for this chat' });
            }

            if (!isCoreConnected()) {
                if (job.awaitingCore) {
                    interruptJob(job, 'aborted');
                    return res.json({ ok: true, jobId: job.jobId });
                }
                return res.status(503).json({ error: 'Core is not connected' });
            }

            const sent = sendToCore({ type: 'stop', jobId: job.jobId });
            if (!sent) {
                return res.status(503).json({ error: 'Failed to send stop to core' });
            }

            return res.json({ ok: true, jobId: job.jobId });
        });

        function serializeRequestStatus(item, sendNow) {
            const elapsed = Math.max(0, sendNow - item.receivedAt);
            return {
                entry: item.entry,
                serverNow: item.baseServerNow + elapsed,
            };
        }

        app.get('/api/core/status', async (req, res) => {
            if (!await checkAuth(req, res)) return;

            const sendNow = Date.now();
            const active = Array.from(jobsById.values()).map(serializeJob);
            const finished = recentFinishedJobs.map(serializeJob);
            return res.json({
                connected: isCoreConnected() || asleep || !!waking,
                waking: asleep || !!waking,
                jobs: [...active, ...finished],
                batches: Array.from(batchRecords.values(), serializeBatch),
                chatChanges: Array.from(recentChatChanges.values()),
                requestStatuses: Array.from(activeRequestStatuses.values(), (item) => serializeRequestStatus(item, sendNow)),
                emotions: Array.from(syncedEmotions.values()),
                launcher: getLauncherStatus?.() ?? null,
            });
        });

        const batchJsonParser = express.json({ limit: MAX_BATCH_PAYLOAD_BYTES });
        app.post('/api/core/batch', batchJsonParser, async (req, res) => {
            if (!await checkAuth(req, res)) return;

            const { kind, chaId, chatId, clearMode, items, fileName, content } = req.body ?? {};
            if (!VALID_BATCH_KINDS.has(kind)) {
                return res.status(400).json({ error: "kind must be 'po' or 'multisend'" });
            }
            if (typeof chaId !== 'string' || chaId.length === 0 || typeof chatId !== 'string' || chatId.length === 0) {
                return res.status(400).json({ error: 'chaId and chatId (non-empty strings) are required' });
            }

            let dispatchPayload = null;
            let initialTotal = 0;
            let sanitizedFileName;
            let resolvedClearMode = false;

            if (kind === 'multisend') {
                if (!Array.isArray(items) || items.length === 0 || items.length > MAX_BATCH_ITEMS) {
                    return res.status(400).json({ error: `items must be a non-empty array of at most ${MAX_BATCH_ITEMS} strings` });
                }
                const normalizedItems = [];
                for (const item of items) {
                    if (typeof item !== 'string') {
                        return res.status(400).json({ error: 'Every multisend item must be a string' });
                    }
                    normalizedItems.push(item);
                }
                resolvedClearMode = clearMode === true;
                initialTotal = normalizedItems.length;
                dispatchPayload = { kind: 'multisend', clearMode: resolvedClearMode, items: normalizedItems };
            } else {
                if (typeof content !== 'string' || content.length === 0) {
                    return res.status(400).json({ error: 'content (non-empty string) is required for po batch' });
                }
                sanitizedFileName = sanitizeBatchFileName(fileName, 'file.po');
                dispatchPayload = { kind: 'po', fileName: sanitizedFileName, content };
            }

            if (!await coreReady()) {
                return res.status(503).json({ error: 'Core is not connected' });
            }

            const existing = activeJobsByChat.get(chatId);
            if (existing) {
                return res.status(409).json({ error: 'A job is already in progress for this chat', jobId: existing.jobId });
            }

            const jobId = crypto.randomUUID();
            const now = Date.now();
            const job = {
                jobId,
                chaId,
                chatId,
                mode: 'batch',
                batchKind: kind,
                state: 'queued',
                startedAt: now,
            };
            const rec = {
                jobId,
                chaId,
                chatId,
                batchKind: kind,
                state: 'queued',
                startedAt: now,
                updatedAt: now,
                ...(sanitizedFileName ? { fileName: sanitizedFileName } : {}),
                ...(resolvedClearMode ? { clearMode: true } : {}),
                progress: { total: initialTotal, completed: 0, succeeded: 0, failed: 0, skipped: 0 },
                failures: [],
            };

            activeJobsByChat.set(chatId, job);
            jobsById.set(jobId, job);
            batchRecords.set(jobId, rec);

            const sent = sendToCore({
                type: 'batch',
                jobId,
                chaId,
                chatId,
                ...dispatchPayload,
            });
            if (!sent) {
                activeJobsByChat.delete(chatId);
                jobsById.delete(jobId);
                batchRecords.delete(jobId);
                return res.status(503).json({ error: 'Failed to dispatch batch job to core' });
            }

            // The complete command is now owned by the core, even if the
            // browser closes before receiving this HTTP response.
            if (kind === 'multisend' && typeof req.body.submissionId === 'string' && req.body.submissionId.length === 36) {
                job.submissionId = req.body.submissionId;
                acknowledgeSubmission(job);
            }
            pruneBatchRecords();
            persistBatches();
            broadcastSse(jobEventPayload(job));
            const serialized = serializeBatch(rec);
            broadcastSse({ type: 'batch', batch: serialized });
            return res.json({ jobId, batch: serialized });
        });

        const batchArtifactParser = express.raw({ type: () => true, limit: MAX_BATCH_PAYLOAD_BYTES });
        app.post('/api/core/batch-artifact', batchArtifactParser, async (req, res) => {
            if (!isCoreRequest(req)) {
                return res.status(403).json({ error: 'Core authentication required' });
            }
            const rawJobId = Array.isArray(req.headers['x-batch-job-id']) ? req.headers['x-batch-job-id'][0] : req.headers['x-batch-job-id'];
            const jobId = clampString(rawJobId, 128).trim();
            if (!jobId) {
                return res.status(400).json({ error: 'x-batch-job-id header is required' });
            }
            const rec = batchRecords.get(jobId);
            if (!rec || rec.batchKind !== 'po') {
                return res.status(404).json({ error: 'PO batch job not found' });
            }
            if (rec.endedAt !== undefined) {
                return res.status(409).json({ error: 'Batch job is no longer active' });
            }
            if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
                return res.status(400).json({ error: 'Non-empty artifact body is required' });
            }

            const rawFileName = Array.isArray(req.headers['x-batch-file-name']) ? req.headers['x-batch-file-name'][0] : req.headers['x-batch-file-name'];
            let decodedName = '';
            if (typeof rawFileName === 'string' && rawFileName) {
                try { decodedName = decodeURIComponent(rawFileName); } catch { decodedName = rawFileName; }
            }
            const fileName = sanitizeBatchFileName(decodedName || rec.artifact?.fileName || `translated-${rec.fileName || 'file.po'}`, 'translated.po');
            const translatedCount = Math.floor(finiteNonNeg(Number(req.headers['x-batch-translated-count']), rec.progress.succeeded));
            const totalCount = Math.floor(finiteNonNeg(Number(req.headers['x-batch-total-count']), rec.progress.total));
            const partial = String(req.headers['x-batch-partial'] ?? '') === '1' || translatedCount < totalCount;

            const artifactId = rec.artifact?.artifactId || crypto.randomUUID();
            const artifactPath = getBatchArtifactPath(artifactId);
            if (!artifactPath) {
                return res.status(500).json({ error: 'Invalid artifact path' });
            }
            try {
                fs.mkdirSync(batchArtifactsDir, { recursive: true });
                const tmpPath = `${artifactPath}.${process.pid}.${Date.now()}.tmp`;
                fs.writeFileSync(tmpPath, req.body);
                fs.renameSync(tmpPath, artifactPath);
            } catch (err) {
                logger.error?.('[CoreHost] Failed to save batch artifact:', err?.message || err);
                return res.status(500).json({ error: 'Failed to persist batch artifact' });
            }

            rec.artifact = {
                artifactId,
                fileName,
                bytes: req.body.length,
                translatedCount,
                totalCount,
                partial,
                createdAt: Date.now(),
            };
            rec.updatedAt = Date.now();
            persistBatches();
            broadcastSse({ type: 'batch', batch: serializeBatch(rec) });
            return res.json({ ok: true, artifact: { ...rec.artifact } });
        });

        app.get('/api/core/batch-artifacts/:artifactId', async (req, res) => {
            if (!await checkAuth(req, res)) return;
            const artifactId = typeof req.params?.artifactId === 'string' ? req.params.artifactId.trim() : '';
            if (!VALID_ARTIFACT_ID_RE.test(artifactId)) {
                return res.status(400).json({ error: 'Invalid artifactId' });
            }
            let matched = null;
            for (const rec of batchRecords.values()) {
                if (rec.artifact?.artifactId === artifactId) {
                    matched = rec.artifact;
                    break;
                }
            }
            if (!matched) {
                return res.status(404).json({ error: 'Batch artifact not found' });
            }
            const artifactPath = getBatchArtifactPath(artifactId);
            if (!artifactPath || !fs.existsSync(artifactPath)) {
                return res.status(404).json({ error: 'Batch artifact file not found' });
            }
            try {
                const buf = fs.readFileSync(artifactPath);
                const asciiName = matched.fileName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_') || 'translated.po';
                res.setHeader('Content-Type', 'text/x-gettext-translation; charset=utf-8');
                res.setHeader('Cache-Control', 'no-store');
                res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(matched.fileName)}`);
                return res.send(buf);
            } catch (err) {
                logger.error?.('[CoreHost] Failed to read batch artifact:', err?.message || err);
                return res.status(500).json({ error: 'Failed to read batch artifact' });
            }
        });

        app.delete('/api/core/batches/:jobId', async (req, res) => {
            if (!await checkAuth(req, res)) return;
            const jobId = typeof req.params?.jobId === 'string' ? req.params.jobId.trim() : '';
            if (!jobId) {
                return res.status(400).json({ error: 'jobId is required' });
            }
            if (jobsById.has(jobId)) {
                return res.status(409).json({ error: 'Cannot dismiss an active batch job' });
            }
            const rec = batchRecords.get(jobId);
            if (!rec) {
                return res.status(404).json({ error: 'Batch job not found' });
            }
            batchRecords.delete(jobId);
            if (rec.artifact?.artifactId) {
                unlinkBatchArtifact(rec.artifact.artifactId);
            }
            persistBatches();
            broadcastSse({ type: 'batch-dismissed', jobId });
            return res.json({ ok: true });
        });

        const ttsAudioParser = express.raw({ type: () => true, limit: MAX_TTS_AUDIO_BYTES });
        app.post('/api/core/tts-audio', ttsAudioParser, async (req, res) => {
            if (!isCoreRequest(req)) {
                return res.status(403).json({ error: 'Core authentication required' });
            }
            const chaId = clampString(Array.isArray(req.headers['x-tts-cha-id']) ? req.headers['x-tts-cha-id'][0] : req.headers['x-tts-cha-id'], 128).trim();
            const chatId = clampString(Array.isArray(req.headers['x-tts-chat-id']) ? req.headers['x-tts-chat-id'][0] : req.headers['x-tts-chat-id'], 128).trim();
            if (!chaId || !chatId) {
                return res.status(400).json({ error: 'x-tts-cha-id and x-tts-chat-id headers are required' });
            }
            if (sseClients.size === 0) {
                return res.json({ ok: true, skipped: true, reason: 'no-clients' });
            }
            if (!Buffer.isBuffer(req.body) || req.body.length === 0) {
                return res.status(400).json({ error: 'Non-empty audio body is required' });
            }
            const rawMime = Array.isArray(req.headers['x-tts-mime']) ? req.headers['x-tts-mime'][0] : req.headers['x-tts-mime'];
            const baseMime = typeof rawMime === 'string' ? rawMime.split(';')[0].trim().toLowerCase() : '';
            const mimeType = ALLOWED_TTS_MIME_RE.test(baseMime) ? baseMime : 'audio/mpeg';

            pruneTtsClips();
            const clipId = crypto.randomUUID();
            const expiresAt = Date.now() + TTS_CLIP_TTL_MS;
            const timer = setTimeout(() => {
                deleteTtsClip(clipId);
            }, TTS_CLIP_TTL_MS);
            timer.unref?.();
            ttsClips.set(clipId, {
                buffer: req.body,
                mimeType,
                expiresAt,
                chaId,
                chatId,
                timer,
            });
            pruneTtsClips();
            return res.json({
                ok: true,
                clipId,
                audioUrl: `/api/core/tts/${clipId}`,
                mimeType,
                bytes: req.body.length,
            });
        });

        app.get('/api/core/tts/:clipId', async (req, res) => {
            if (!await checkAuth(req, res)) return;
            const clipId = typeof req.params?.clipId === 'string' ? req.params.clipId.trim() : '';
            if (!VALID_CLIP_ID_RE.test(clipId)) {
                return res.status(400).json({ error: 'Invalid clipId' });
            }
            pruneTtsClips();
            const clip = ttsClips.get(clipId);
            if (!clip) {
                return res.status(404).json({ error: 'TTS clip not found or expired' });
            }
            res.setHeader('Content-Type', clip.mimeType);
            res.setHeader('Cache-Control', 'no-store');
            return res.send(clip.buffer);
        });

        app.get('/api/core/events', async (req, res) => {
            if (!await checkAuth(req, res)) return;
            noteClientTimezone(req);
            wakeCore();

            req.socket?.setTimeout?.(0);
            res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
            res.setHeader('Cache-Control', 'no-cache, no-transform');
            res.setHeader('Connection', 'keep-alive');
            res.setHeader('X-Accel-Buffering', 'no');
            compressSse(req, res);
            res.flushHeaders?.();

            sseClients.add(res);
            ensureSsePingTimer();
            try {
                writeSse(res, ': connected\n\n');
            } catch {
                removeSseClient(res);
                return;
            }
            notifySseClients();

            for (const job of jobsById.values()) {
                writeSseEvent(res, jobEventPayload(job));
                // Deltas only make sense on top of what the phone already has:
                // a fresh connection gets the whole text so far once.
                if (typeof job.streamText === 'string' && job.streamText.length > 0) {
                    writeSseEvent(res, {
                        type: 'stream', jobId: job.jobId, chaId: job.chaId, chatId: job.chatId, text: job.streamText,
                        ...(job.separateContinuation ? { separateContinuation: true } : {}),
                        ...(job.continuesInput ? { continuesInput: true } : {}),
                        ...(job.streamComplete ? { complete: true } : {}),
                    });
                }
            }
            prunePendingPermissions();
            if (pendingPermissions.size > 0) {
            }
            for (const perm of pendingPermissions.values()) {
                writeSseEvent(res, {
                    type: 'permission-request',
                    key: perm.key,
                    pluginName: perm.pluginName,
                    permission: perm.permission,
                });
            }
            if (outage) writeSseEvent(res, outage);
            for (const pending of pendingCoreAlerts.values()) {
                writeSseEvent(res, pending);
            }
            const sendNow = Date.now();
            for (const item of activeRequestStatuses.values()) {
                const { entry, serverNow } = serializeRequestStatus(item, sendNow);
                writeSseEvent(res, { type: 'request-status', entry, serverNow });
            }
            for (const entry of syncedEmotions.values()) {
                writeSseEvent(res, { type: 'emotion', ...entry });
            }
            for (const rec of batchRecords.values()) {
                writeSseEvent(res, { type: 'batch', batch: serializeBatch(rec) });
            }

            const cleanup = () => removeSseClient(res);
            req.on('close', cleanup);
            res.on('close', cleanup);
        });

        // Both previews use the same single-core queue, timeout and disconnect handling.
        app.post(['/api/core/preview', '/api/core/translate-input', '/api/core/translate-body'], jsonParser, async (req, res) => {
            if (!await checkAuth(req, res)) return;

            const { chaId, chatId, text, reverse } = req.body ?? {};
            const translateInput = req.path === '/api/core/translate-input';
            const translateBody = req.path === '/api/core/translate-body';
            const { index, messageId, regenerate } = req.body ?? {};
            if (translateBody && (typeof text !== 'string' || !text || !Number.isSafeInteger(index) ||
                index < -1 || typeof messageId !== 'string' || typeof regenerate !== 'boolean')) {
                return res.status(400).json({ error: 'Invalid message translation target' });
            }
            if (translateInput && (typeof text !== 'string' || typeof reverse !== 'boolean')) {
                return res.status(400).json({ error: 'Translation requires text and direction' });
            }
            if (
                typeof chaId !== 'string' || chaId.length === 0 ||
                typeof chatId !== 'string' || chatId.length === 0 ||
                (text !== undefined && typeof text !== 'string')
            ) {
                return res.status(400).json({ error: 'chaId, chatId (non-empty strings) and optional text (string) are required' });
            }

            if (!await coreReady()) {
                return res.status(503).json({ error: 'Core is not connected' });
            }

            const requestId = crypto.randomUUID();

            const resultPromise = new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    pendingPreviews.delete(requestId);
                    sendToCore({ type: 'cancel-preview', requestId });
                    const err = new Error('Preview timed out');
                    err.code = 'TIMEOUT';
                    reject(err);
                }, PREVIEW_TIMEOUT_MS);
                pendingPreviews.set(requestId, { resolve, reject, timer });
            });

            const sent = sendToCore({
                type: 'preview',
                ...(!translateInput && !translateBody && req.body?.messagesOnly === true ? { messagesOnly: true } : {}),
                ...(translateInput ? { translateReverse: reverse } : {}),
                ...(translateBody ? { bodyTranslation: { index, messageId, regenerate,
                    ...(index === -1 && messageId === '' && req.body.summary === true ? { summary: true } : {}),
                } } : {}),
                requestId,
                chaId,
                chatId,
                ...(typeof text === 'string' ? { text } : {}),
            });
            if (!sent) {
                const pending = pendingPreviews.get(requestId);
                if (pending) {
                    clearTimeout(pending.timer);
                    pendingPreviews.delete(requestId);
                }
                resultPromise.catch(() => {});
                return res.status(503).json({ error: 'Failed to dispatch preview to core' });
            }

            try {
                const result = await resultPromise;
                if (!result.ok) {
                    return res.status(500).json({ ok: false, error: result.error || 'Preview failed' });
                }
                if (translateBody) return res.json({ ok: true, translation: result.prompt.value, fresh: result.prompt.fresh });
                if (translateInput) return res.json({ ok: true, translation: result.prompt });
                return res.json({ ok: true, prompt: result.prompt });
            } catch (err) {
                const status = err?.code === 'TIMEOUT' ? 504 : 503;
                return res.status(status).json({ ok: false, error: err?.message || 'Preview failed' });
            }
        });

        // Edits a device made while the core works on that chat. The core
        // applies them to the chat it holds, so they are saved with the reply.
        app.post('/api/core/chat-edit', batchJsonParser, async (req, res) => {
            if (!await checkAuth(req, res)) return;
            const { chaId, chatId, ops } = req.body ?? {};
            if (typeof chaId !== 'string' || !chaId || typeof chatId !== 'string' || !chatId ||
                !Array.isArray(ops) || ops.length === 0 || ops.length > 10000) {
                return res.status(400).json({ error: 'chaId, chatId and ops are required' });
            }
            if (!await coreReady()) {
                return res.status(503).json({ error: 'Core is not connected' });
            }
            const requestId = crypto.randomUUID();
            const resultPromise = new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    pendingPreviews.delete(requestId);
                    const err = new Error('Chat edit timed out');
                    err.code = 'TIMEOUT';
                    reject(err);
                }, CHAT_EDIT_TIMEOUT_MS);
                pendingPreviews.set(requestId, { resolve, reject, timer });
            });
            if (!sendToCore({ type: 'chat-edit', requestId, chaId, chatId, ops })) {
                const pending = pendingPreviews.get(requestId);
                if (pending) {
                    clearTimeout(pending.timer);
                    pendingPreviews.delete(requestId);
                }
                resultPromise.catch(() => {});
                return res.status(503).json({ error: 'Failed to send the edit to core' });
            }
            try {
                const result = await resultPromise;
                if (!result.ok) return res.status(500).json({ ok: false, error: result.error || 'Chat edit failed' });
                return res.json({ ok: true });
            } catch (err) {
                return res.status(err?.code === 'TIMEOUT' ? 504 : 503).json({ ok: false, error: err?.message || 'Chat edit failed' });
            }
        });

        app.get('/api/plugin-ui/config', async (req, res) => {
            if (!await checkAuth(req, res)) return;
            return res.json({ enabled: true });
        });

        // The phone's WebSocket cannot carry the auth headers, so it first
        // gets a short-lived one-time ticket over an authenticated request.
        app.post('/api/plugin-ui/ticket', async (req, res) => {
            if (!await checkAuth(req, res)) return;
            // Not before the core can answer what the page asks it to draw.
            await coreReady();
            const now = Date.now();
            for (const [t, exp] of pluginUiTickets) {
                if (exp < now) pluginUiTickets.delete(t);
            }
            const ticket = crypto.randomBytes(24).toString('hex');
            pluginUiTickets.set(ticket, now + PLUGIN_UI_TICKET_TTL_MS);
            return res.json({ ticket });
        });

        app.post('/api/core/alert-answer', jsonParser, async (req, res) => {
            if (!await checkAuth(req, res)) return;

            const { alertId, answer } = req.body ?? {};
            if (typeof alertId !== 'string' || (answer !== undefined && typeof answer !== 'string')) {
                return res.status(400).json({ error: 'alertId (string) and answer (string) are required' });
            }
            // First answer wins; later ones (another device) are ignored.
            if (!pendingCoreAlerts.delete(alertId)) return res.json({ ok: false });
            broadcastSse({ type: 'core-alert-resolved', alertId });
            answerCoreAlert(alertId, answer ?? '');
            return res.json({ ok: true });
        });

        // Home refresh button: reload the core page too, so plugins start
        // fresh there as they would after a page refresh. Never during a job.
        app.post('/api/core/reload', jsonParser, async (req, res) => {
            if (!await checkAuth(req, res)) return;
            if (activeJobsByChat.size > 0) {
                return res.status(409).json({ error: 'A chat is still being generated' });
            }
            await coreReady();
            return res.json({ ok: await reloadCorePage() });
        });

        // A page shows its loading screen until this answers.
        app.post('/api/core/wake', async (req, res) => {
            if (!await checkAuth(req, res)) return;
            return res.json({ ok: await coreReady() });
        });

        // A client reports now and then that someone is using it.
        app.post('/api/core/activity', async (req, res) => {
            if (!await checkAuth(req, res)) return;
            noteUse();
            return res.json({ ok: true });
        });

        app.post('/api/core/permission-answered', jsonParser, async (req, res) => {
            if (!await checkAuth(req, res)) return;

            const { key } = req.body ?? {};
            if (typeof key !== 'string' || !PERMISSION_KEY_RE.test(key)) {
                return res.status(400).json({ error: 'Valid permission key is required' });
            }

            pendingPermissions.delete(key);
            broadcastSse({ type: 'permission-resolved', key });
            sendToCore({ type: 'permission-state-changed' });
            return res.json({ ok: true });
        });

    }

    function attachWebSocket(server) {
        const idleTimer = setInterval(() => {
            if (isSleepDue() || isIdleReloadDue()) sendToCore({ type: 'idle-check' });
        }, idleCheckIntervalMs);
        idleTimer.unref();
        server.on('close', () => clearInterval(idleTimer));

        const wsServer = new WebSocketServer({ noServer: true });

        // Message texts and markup, over mobile data: compressed they are about a
        // sixth. (The core's own socket is loopback and stays plain.)
        const phoneWsServer = new WebSocketServer({ noServer: true, maxPayload: 32 * 1024 * 1024, perMessageDeflate: { threshold: 128 } });

        server.on('upgrade', (req, socket, head) => {
            try {
                const reqUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
                if (reqUrl.pathname === PLUGIN_UI_WS_PATH) {
                    const ticket = reqUrl.searchParams.get('ticket') || '';
                    const exp = pluginUiTickets.get(ticket);
                    pluginUiTickets.delete(ticket);
                    if (!exp || exp < Date.now()) {
                        socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
                        socket.destroy();
                        return;
                    }
                    phoneWsServer.handleUpgrade(req, socket, head, (ws) => {
                        phoneWsServer.emit('connection', ws, req);
                    });
                    return;
                }
                if (reqUrl.pathname !== CORE_WS_PATH) {
                    return;
                }
                wsServer.handleUpgrade(req, socket, head, (ws) => {
                    wsServer.emit('connection', ws, req);
                });
            } catch {
                socket.write('HTTP/1.1 400 Bad Request\r\n\r\n');
                socket.destroy();
            }
        });

        phoneWsServer.on('connection', (ws) => {
            if (activePhoneWs && activePhoneWs !== ws) {
                try { activePhoneWs.close(4010, 'Replaced by a newer connection'); } catch {}
            }
            activePhoneWs = ws;
            let alive = true;
            const pingTimer = setInterval(() => {
                if (ws.readyState !== ws.OPEN) return;
                if (!alive) { ws.terminate(); return; }
                alive = false;
                // A page cannot see a WebSocket ping, so it gets a message too.
                try { ws.ping(); ws.send(PLUGIN_UI_PING); } catch {}
            }, HEARTBEAT_INTERVAL_MS);
            ws.on('pong', () => { alive = true; });
            ws.on('message', (raw) => {
                if (activePhoneWs !== ws) return;
                let msg;
                try {
                    msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf-8'));
                } catch {
                    return;
                }
                if (!msg || typeof msg !== 'object' || msg.type !== 'pui') return;
                if (msg.op === 'ping') {
                    try { ws.send(PLUGIN_UI_PING); } catch {}
                    return;
                }
                if (PLUGIN_UI_INPUT_OPS.has(msg.op) && msg.evType !== 'scroll') noteUse();
                sendToCore(msg);
            });
            ws.on('close', () => {
                clearInterval(pingTimer);
                if (activePhoneWs === ws) {
                    activePhoneWs = null;
                    lastActiveAt = Date.now();
                    sendToCore({ type: 'pui', op: 'phone-gone' });
                }
            });
            ws.on('error', () => {});
        });

        wsServer.on('connection', (ws) => {
            let authenticated = false;
            let alive = true;
            let pingTimer = null;

            const authTimer = setTimeout(() => {
                if (!authenticated) {
                    ws.close(4001, 'Authentication timeout');
                }
            }, AUTH_TIMEOUT_MS);

            ws.on('pong', () => {
                alive = true;
            });

            ws.on('message', (raw) => {
                let msg;
                try {
                    msg = JSON.parse(typeof raw === 'string' ? raw : raw.toString('utf-8'));
                } catch {
                    ws.close(4000, 'Invalid JSON');
                    return;
                }

                if (!authenticated) {
                    clearTimeout(authTimer);
                    if (msg?.type !== 'hello' || !isValidCoreKey(msg.key)) {
                        ws.close(4001, 'Unauthorized');
                        return;
                    }
                    if (isCoreConnected()) {
                        ws.close(4009, 'Core already connected');
                        return;
                    }
                    authenticated = true;
                    activeCoreWs = ws;
                    activeCorePage = typeof msg.page === 'string' && msg.page ? msg.page : null;
                    lastCoreEmotionSeqByKey.clear();
                    clearTimeout(reconnectTimer);
                    reconnectTimer = null;
                    // The same Chromium can reconnect with running or completed
                    // work. A fresh runtime has neither; never dispatch it twice.
                    const resumed = new Set(Array.isArray(msg.jobs) ? msg.jobs : []);
                    const takeovers = [];
                    for (const job of Array.from(jobsById.values())) {
                        if (resumed.has(job.jobId)) {
                            delete job.awaitingCore;
                            continue;
                        }
                        const reply = findJobReply(job);
                        if (reply) takeovers.push({ job, reply });
                        else finishJob(job, 'error', 'Core restarted');
                    }
                    if (resumed.size === 0) {
                        clearActiveRequestStatuses();
                    } else if (activeRequestStatuses.size > 0) {
                        const now = Date.now();
                        for (const [id, item] of Array.from(activeRequestStatuses.entries())) {
                            if (item.entry.chatId && !activeJobsByChat.has(item.entry.chatId)) {
                                activeRequestStatuses.delete(id);
                                broadcastSse({ type: 'request-status', removed: id, serverNow: now });
                            }
                        }
                    }
                    logger.info?.('[CoreHost] Core WebSocket connected and authenticated');
                    try {
                        ws.send(JSON.stringify({
                            type: 'hello_ack',
                            jobs: [...jobsById.keys()],
                            serverDisplay: true,
                            sseClients: sseClients.size,
                        }));
                        notifyActiveChat();
                    } catch {
                        ws.close(1011, 'Failed to send ack');
                        return;
                    }
                    if (outage) {
                        outage = null;
                        broadcastSse({ type: 'core-outage', state: 'recovered' });
                    }
                    resumeJobs(takeovers);
                    // The data was replaced while this page was loading.
                    reloadStalePage();
                    wakeDone?.();
                    // The phone socket may have stayed open while the core restarted.
                    sendToPhone({ type: 'pui', op: 'resync' });
                    // Tell the core the current root DB revision so it can catch up on
                    // patches it missed while disconnected (it rebases if its etag differs).
                    if (typeof getDbEtag === 'function') {
                        Promise.resolve()
                            .then(() => getDbEtag())
                            .then((etag) => {
                                if (typeof etag === 'string' && etag && ws.readyState === ws.OPEN) {
                                    ws.send(JSON.stringify({ type: 'db-etag', etag }));
                                }
                            })
                            .catch(() => {});
                    }
                    pingTimer = setInterval(() => {
                        if (ws.readyState !== ws.OPEN) return;
                        if (!alive) {
                            ws.terminate();
                            return;
                        }
                        alive = false;
                        try { ws.ping(); } catch {}
                    }, HEARTBEAT_INTERVAL_MS);
                    return;
                }

                handleCoreMessage(msg);
            });

            ws.on('close', () => {
                clearTimeout(authTimer);
                if (pingTimer) {
                    clearInterval(pingTimer);
                    pingTimer = null;
                }
                if (activeCoreWs === ws) {
                    activeCoreWs = null;
                    activeCorePage = null;
                    logger.warn?.('[CoreHost] Core WebSocket disconnected');
                    rejectAllPendingPreviews('Core disconnected');
                    for (const alertId of pendingCoreAlerts.keys()) broadcastSse({ type: 'core-alert-resolved', alertId });
                    dropPendingCoreAlerts();
                    if (jobsById.size || activeRequestStatuses.size) {
                        const lostAt = Date.now();
                        reconnectTimer = setTimeout(() => endLostJobs(lostAt), CORE_RECONNECT_GRACE_MS);
                        reconnectTimer.unref();
                    }
                }
            });

            ws.on('error', (err) => {
                logger.error?.('[CoreHost] Core WebSocket error:', err?.message || err);
            });
        });
    }

    return {
        hasCoreKeyHeader,
        isCoreRequest,
        getRequestOrigin,
        isRootDbWriteRequest,
        isCoreConnected,
        wakeCore,
        getCoreKey: () => coreKey,
        getTimezone: () => timezone,
        broadcastDbEvent,
        notifyDbReplaced,
        noteCorePage,
        isStaleCorePage,
        reloadStaleCore,
        isChatBusy,
        notifyActiveChat,
        noteOutage,
        askDialog,
        attachRoutes,
        attachWebSocket,
    };
}

module.exports = { createCoreHost };
