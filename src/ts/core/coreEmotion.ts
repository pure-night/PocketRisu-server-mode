import { get } from 'svelte/store'
import { hasher } from '../parser/parser.svelte'
import { removePersistentKey, writePersistentBytes } from '../storage/persistentKv'
import { CharEmotion } from '../stores.svelte'
import type { ActiveChat } from './activeChat'

// Dedicated KV prefix for built-in viewScreen === 'imggen' results.
// Intentionally separate from chat inlays ('inlay/') and DB-referenced
// character assets ('assets/').
export const VIEW_SCREEN_IMGGEN_PREFIX = 'cache/viewscreen-imggen/'
export const MAX_EMOTION_HISTORY = 4

export type CoreEmotionViewScreen = 'emotion' | 'imggen'
export type EmotionTuple = [string, string, number]

export interface CoreEmotionState {
    chaId: string
    chatId: string
    viewScreen: CoreEmotionViewScreen
    history: EmotionTuple[]
    seq: number
    updatedAt: number
}

export interface CoreEmotionJobContext {
    chaId: string
    chatId: string
    before: EmotionTuple[]
}

const IMAGE_DATA_URI_RE = /^data:image\/([a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/=\s]+)$/
const MIME_TO_EXT: Record<string, string> = {
    png: 'png',
    jpeg: 'jpg',
    jpg: 'jpg',
    webp: 'webp',
    gif: 'gif',
    avif: 'avif',
    bmp: 'bmp',
}

function roomKey(chaId: string, chatId: string): string {
    return `${chaId}\0${chatId}`
}

function clampString(value: unknown, maxLen: number): string {
    if (typeof value !== 'string') return ''
    return value.length > maxLen ? value.slice(0, maxLen) : value
}

export function isAllowedEmotionAssetRef(asset: string): boolean {
    if (typeof asset !== 'string') return false
    const trimmed = asset.trim()
    if (!trimmed) return false
    if (trimmed.includes('..') || trimmed.includes('\0') || trimmed.includes('\\')) return false
    if (trimmed.startsWith('data:image/')) {
        return trimmed.length <= 2048
    }
    if (trimmed.length > 1024) return false
    if (trimmed.startsWith('data:') || trimmed.startsWith('javascript:')) return false
    return (
        trimmed.startsWith('assets/') ||
        trimmed.startsWith(VIEW_SCREEN_IMGGEN_PREFIX) ||
        trimmed.startsWith('https://') ||
        trimmed.startsWith('http://')
    )
}

export function sanitizeCoreEmotionState(raw: unknown): CoreEmotionState | null {
    if (!raw || typeof raw !== 'object') return null
    const obj = raw as Record<string, unknown>
    const chaId = clampString(obj.chaId, 128).trim()
    const chatId = clampString(obj.chatId, 128).trim()
    const viewScreen = obj.viewScreen
    if (!chaId || !chatId) return null
    if (viewScreen !== 'emotion' && viewScreen !== 'imggen') return null
    const seq = typeof obj.seq === 'number' && Number.isInteger(obj.seq) && obj.seq > 0 ? obj.seq : 0
    if (seq <= 0) return null
    const updatedAt = typeof obj.updatedAt === 'number' && Number.isFinite(obj.updatedAt) && obj.updatedAt >= 0
        ? Math.floor(obj.updatedAt)
        : Date.now()
    if (!Array.isArray(obj.history) || obj.history.length === 0) return null
    const history: EmotionTuple[] = []
    for (const item of obj.history.slice(-MAX_EMOTION_HISTORY)) {
        if (!Array.isArray(item) || item.length < 3) continue
        const label = clampString(item[0], 120)
        const assetRef = typeof item[1] === 'string' ? item[1].trim() : ''
        const ts = typeof item[2] === 'number' && Number.isFinite(item[2]) && item[2] >= 0
            ? Math.floor(item[2])
            : -1
        if (!assetRef || !isAllowedEmotionAssetRef(assetRef) || ts < 0) continue
        history.push([label, assetRef, ts])
    }
    if (history.length === 0) return null
    return {
        chaId,
        chatId,
        viewScreen,
        history,
        seq,
        updatedAt,
    }
}

export function decodeImageDataUri(dataUri: string): { bytes: Uint8Array; ext: string } | null {
    const match = IMAGE_DATA_URI_RE.exec(dataUri.trim())
    if (!match) return null
    const subtype = match[1].toLowerCase()
    const ext = MIME_TO_EXT[subtype] ?? 'png'
    const cleanBase64 = match[2].replace(/\s+/g, '')
    if (!cleanBase64) return null
    try {
        const bytes = new Uint8Array(Buffer.from(cleanBase64, 'base64'))
        if (bytes.byteLength === 0) return null
        return { bytes, ext }
    } catch {
        return null
    }
}

export async function persistViewScreenImageAsset(dataUri: string): Promise<string> {
    const decoded = decodeImageDataUri(dataUri)
    if (!decoded) {
        throw new Error('Invalid generated image data URI')
    }
    const hash = await hasher(decoded.bytes)
    const key = `${VIEW_SCREEN_IMGGEN_PREFIX}${hash}.${decoded.ext}`
    await writePersistentBytes(key, decoded.bytes)
    return key
}

function cloneHistory(list: EmotionTuple[] | undefined): EmotionTuple[] {
    if (!Array.isArray(list) || list.length === 0) return []
    return list.slice(-MAX_EMOTION_HISTORY).map((t) => [
        String(t[0] ?? ''),
        String(t[1] ?? ''),
        Number.isFinite(Number(t[2])) && Number(t[2]) >= 0 ? Math.floor(Number(t[2])) : 0,
    ] as EmotionTuple)
}

function sameHistory(a: EmotionTuple[], b: EmotionTuple[]): boolean {
    if (a.length !== b.length) return false
    for (let i = 0; i < a.length; i++) {
        if (a[i][0] !== b[i][0] || a[i][1] !== b[i][1] || a[i][2] !== b[i][2]) {
            return false
        }
    }
    return true
}

export function createCoreEmotionPublisher(opts: {
    send: (payload: Record<string, unknown>) => void
}) {
    const historyByRoom = new Map<string, EmotionTuple[]>()
    const publishedByRoom = new Map<string, CoreEmotionState>()
    let seq = 0

    function prepareJobContext(chaId: string, chatId: string): CoreEmotionJobContext {
        const key = roomKey(chaId, chatId)
        const saved = historyByRoom.get(key)
        const current = { ...get(CharEmotion) }
        if (saved && saved.length > 0) {
            current[chaId] = cloneHistory(saved)
        } else {
            delete current[chaId]
        }
        CharEmotion.set(current)
        return {
            chaId,
            chatId,
            before: cloneHistory(current[chaId]),
        }
    }

    async function collectAndPublish(
        ctx: CoreEmotionJobContext,
        viewScreen: string | undefined,
    ): Promise<{ published: boolean; state?: CoreEmotionState; error?: string }> {
        if (viewScreen !== 'emotion' && viewScreen !== 'imggen') {
            return { published: false }
        }
        const store = get(CharEmotion)
        const after = cloneHistory(store[ctx.chaId])
        if (after.length === 0 || sameHistory(ctx.before, after)) {
            return { published: false }
        }

        const key = roomKey(ctx.chaId, ctx.chatId)
        const nextHistory: EmotionTuple[] = []
        let replacedDataUri = false

        for (const [label, rawAsset, ts] of after) {
            let asset = rawAsset.trim()
            if (viewScreen === 'imggen' && asset.startsWith('data:image/')) {
                try {
                    asset = await persistViewScreenImageAsset(asset)
                    replacedDataUri = true
                } catch (err) {
                    const detail = err instanceof Error ? err.message : String(err)
                    console.warn('[core] failed to persist viewScreen imggen asset:', err)
                    return { published: false, error: `Generated image save failed: ${detail}` }
                }
            }
            if (!isAllowedEmotionAssetRef(asset)) {
                return { published: false, error: 'Unsupported emotion asset reference' }
            }
            nextHistory.push([clampString(label, 120), asset, ts])
        }

        if (replacedDataUri) {
            CharEmotion.set({ ...get(CharEmotion), [ctx.chaId]: cloneHistory(nextHistory) })
        }
        historyByRoom.set(key, cloneHistory(nextHistory))

        const prev = publishedByRoom.get(key)
        if (prev && prev.viewScreen === viewScreen && sameHistory(prev.history, nextHistory)) {
            return { published: false }
        }

        const prevImggenAssets = new Set<string>()
        if (prev) {
            for (const [, asset] of prev.history) {
                if (asset.startsWith(VIEW_SCREEN_IMGGEN_PREFIX)) prevImggenAssets.add(asset)
            }
        }

        const state: CoreEmotionState = {
            chaId: ctx.chaId,
            chatId: ctx.chatId,
            viewScreen,
            history: cloneHistory(nextHistory),
            seq: ++seq,
            updatedAt: Date.now(),
        }
        publishedByRoom.set(key, state)
        opts.send({ type: 'emotion', ...state })

        if (prevImggenAssets.size > 0) {
            const stillReferenced = new Set<string>()
            for (const entry of publishedByRoom.values()) {
                for (const [, asset] of entry.history) {
                    if (asset.startsWith(VIEW_SCREEN_IMGGEN_PREFIX)) stillReferenced.add(asset)
                }
            }
            const removals: Promise<void>[] = []
            for (const oldAsset of prevImggenAssets) {
                if (!stillReferenced.has(oldAsset)) {
                    removals.push(
                        removePersistentKey(oldAsset).catch((err) => {
                            console.warn('[core] failed to remove superseded imggen asset:', err)
                        }),
                    )
                }
            }
            if (removals.length > 0) {
                await Promise.all(removals)
            }
        }

        return { published: true, state }
    }

    return {
        prepareJobContext,
        collectAndPublish,
    }
}
