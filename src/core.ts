import "./ts/core/coreEnv"
import { markCoreRuntime } from "./ts/core/coreFlag"
import "./ts/polyfill"
import "core-js/actual"
import "./ts/storage/database.svelte"
import { loadCoreData } from "./ts/bootstrap"
import { NodeStorage } from "./ts/storage/nodeStorage"
import { getDatabase } from "./ts/storage/database.svelte"
import { saveDb } from "./ts/globalApi.svelte"
import { alertStore, togglePresetsOpenStore } from "./ts/stores.svelte"
import { get } from "svelte/store"
import { startCoreRunner, type CoreRunnerHandle } from "./ts/core/coreRunner"

export interface RisuCoreStatus {
    ready: boolean
    characters: number
    plugins: string[]
    error?: string
}

declare global {
    interface Window {
        __risuCore?: RisuCoreStatus
        __risuCoreToken?: string
        __risuCoreKey?: string
    }
}

const ROOT_DB_KEY = 'database/database.bin'
let activeRunner: CoreRunnerHandle | null = null

function decodeHexUtf8(hex: string): string | null {
    const trimmed = hex.trim()
    if (!trimmed || trimmed.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(trimmed)) {
        return null
    }
    const bytes = new Uint8Array(trimmed.length / 2)
    for (let i = 0; i < bytes.length; i++) {
        bytes[i] = parseInt(trimmed.slice(i * 2, i * 2 + 2), 16)
    }
    return new TextDecoder().decode(bytes)
}

function installDialogGuards() {
    window.alert = (msg?: unknown) => {
        console.warn('[core] suppressed window.alert:', msg)
    }
    window.confirm = (msg?: unknown) => {
        console.warn('[core] suppressed window.confirm:', msg)
        return false
    }
    window.prompt = (msg?: unknown) => {
        console.warn('[core] suppressed window.prompt:', msg)
        return null
    }

    alertStore.subscribe((val) => {
        if (!val || val.type === 'none') return
        console.warn(`[core] auto-dismissed alert (${val.type}): ${val.msg}`)
        activeRunner?.onAlert(val.type, val.msg)
        const relayed = activeRunner?.relayAlert(val)
        if (relayed) {
            // Answered on the phone; the script waits until then.
            void relayed.then((answer) => {
                if (get(alertStore) === val) alertStore.set({ type: 'none', msg: answer })
            })
            return
        }
        const reply = val.type === 'cardexport' ? '{}' : ''
        alertStore.set({ type: 'none', msg: reply })
    })

    togglePresetsOpenStore.subscribe((open) => {
        if (open) {
            queueMicrotask(() => togglePresetsOpenStore.set(false))
        }
    })
}

function installCoreFetchGuard(coreKey: string | null) {
    const origFetch = window.fetch.bind(window)
    window.fetch = (input: RequestInfo | URL, init?: RequestInit) => {
        const rawUrl = typeof input === 'string'
            ? input
            : input instanceof URL
                ? input.href
                : input.url

        try {
            const url = new URL(rawUrl, window.location.origin)
            if (url.origin === window.location.origin && url.pathname.startsWith('/api/')) {
                const headers = new Headers(
                    init?.headers ?? (input instanceof Request ? input.headers : undefined)
                )
                const blockedSession = url.pathname === '/api/session' || url.pathname === '/api/session/claim'
                let blockedRootDb = false
                if (url.pathname === '/api/write' || url.pathname === '/api/remove') {
                    const filePathHex = headers.get('file-path')
                    if (filePathHex && decodeHexUtf8(filePathHex) === ROOT_DB_KEY) {
                        blockedRootDb = true
                    }
                }

                if (blockedSession || blockedRootDb) {
                    const msg = `[core] Core guard blocked request to ${url.pathname}`
                    console.warn(msg)
                    return Promise.reject(new Error(msg))
                }

                headers.delete('x-session-id')
                if (coreKey && !headers.has('x-core-key')) {
                    headers.set('x-core-key', coreKey)
                }
                if (coreKey) headers.set('x-core-page', NodeStorage.corePage)
                return origFetch(input, { ...init, headers })
            }
        } catch {
            // Non-URL input falls through to native fetch
        }

        return origFetch(input, init)
    }
}

function installErrorHandlers() {
    window.addEventListener('error', (event) => {
        console.error('[core] uncaught error:', event.error ?? event.message)
    })
    window.addEventListener('unhandledrejection', (event) => {
        console.error('[core] unhandled rejection:', event.reason)
    })
}

async function bootCore() {
    markCoreRuntime()
    installDialogGuards()
    installErrorHandlers()

    const injectedToken = typeof window.__risuCoreToken === 'string'
        ? window.__risuCoreToken
        : null
    delete window.__risuCoreToken

    const injectedCoreKey = typeof window.__risuCoreKey === 'string'
        ? window.__risuCoreKey
        : null
    delete window.__risuCoreKey

    installCoreFetchGuard(injectedCoreKey)

    NodeStorage.configureCoreMode({
        token: injectedToken,
        coreKey: injectedCoreKey,
        readOnly: false,
        blockRootDbWrites: true,
        allowRootDbPatch: true,
    })

    try {
        await loadCoreData()
        void saveDb().catch((err) => {
            console.error('[core] saveDb loop exited unexpectedly:', err)
        })
        const db = getDatabase()
        const characters = Array.isArray(db?.characters) ? db.characters.length : 0
        const plugins = Array.isArray(db?.plugins)
            ? db.plugins.filter((p) => p?.enabled).map((p) => p.name)
            : []

        if (injectedCoreKey) {
            activeRunner = startCoreRunner({ coreKey: injectedCoreKey, corePage: NodeStorage.corePage })
        } else {
            console.warn('[core] __risuCoreKey not injected; WebSocket runner not started')
        }

        window.__risuCore = {
            ready: true,
            characters,
            plugins,
        }
        console.info(`[core] ready characters=${characters} plugins=${plugins.length} [${plugins.join(', ')}]`)
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error)
        console.error('[core] boot failed:', error)
        window.__risuCore = {
            ready: false,
            characters: 0,
            plugins: [],
            error: message,
        }
    }
}


// Dev inspection (read-only): character/chat summary for picking test targets.
;(window as any).__risuCoreInfo = () => {
    const db = getDatabase()
    return {
        aiModel: db.aiModel,
        subModel: db.subModel,
        characters: db.characters.map((c) => ({
            name: c.name, chaId: c.chaId, type: c.type, chatPage: c.chatPage,
            chats: c.chats.map((ch) => ({ id: ch.id, name: ch.name, lastDate: (ch as any).lastDate })),
        })),
    }
}

void bootCore()
