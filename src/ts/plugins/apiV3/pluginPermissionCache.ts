// Plugin V3 permission decisions, bound to the plugin's code like upstream
// (69a560884, 016d423bb): a decision is stored under `<script hash>_<permission>`,
// so a plugin whose code changes — an update, or a different plugin installed
// under the same name — is asked again, while unchanged code never is.
//
// PocketRisu differences: decisions persist on the server (every device shares
// them and they survive restarts), grants are permanent instead of upstream's
// 3-day reconfirm, denials are remembered as well, and dialogs are shown one
// at a time.

export type PluginPermission = 'fetchLogs' | 'db' | 'dbWrite' | 'mainDom' | 'replacer' | 'provider' | 'sendChat' | 'embedding' | 'inlay'

export const pluginPermissions: PluginPermission[] = ['fetchLogs', 'db', 'dbWrite', 'mainDom', 'replacer', 'provider', 'sendChat', 'embedding', 'inlay']

export const EXTERNAL_WAIT_COOLDOWN_MS = 5 * 60 * 1000
const PERMISSION_KEY_RE = /^[0-9a-f]{64}_[A-Za-z]+$/

type PluginScriptHasher = (data: Uint8Array) => Promise<string>

export function createPluginScriptHashGetter(script: string, hasher: PluginScriptHasher): () => Promise<string> {
    let scriptHash: Promise<string> | undefined

    return () => {
        scriptHash ??= hasher(new TextEncoder().encode(script))
        return scriptHash
    }
}

export function getPluginPermissionKey(scriptHash: string, permission: PluginPermission): string {
    return `${scriptHash}_${permission}`
}

export type PluginPermissionState = {
    cache: [string, boolean | number][]
    // Written before 1.16, when a decision was also kept per plugin name and
    // carried over to any code under that name. No longer read.
    given?: string[]
    denied?: string[]
}

export interface PluginPermissionGateDeps {
    read(): Promise<PluginPermissionState | null>
    write(state: PluginPermissionState): Promise<void>
    remove(): Promise<void>
    // Shows the consent dialog; resolves true when the user allows.
    confirm(pluginName: string, permission: PluginPermission): Promise<boolean>
    // Runs after a denial is saved, before the next queued dialog is shown.
    onDenied(pluginName: string): Promise<void>
    // Server core only: it cannot show a dialog, so before failing it re-reads the
    // shared state for up to this long, waiting for a device to decide. 0/undefined = off.
    externalDecisionWaitMs?: number
    // Server core only: notified before/after waiting for another device's decision.
    onExternalWait?(req: { key: string, pluginName: string, permission: PluginPermission }, phase: 'start' | 'end', decided: boolean | undefined): void
}

export function createPluginPermissionGate(deps: PluginPermissionGateDeps) {
    const decisions = new Map<string, boolean>()
    let loaded: Promise<void> | null = null
    let writing: Promise<void> = Promise.resolve()
    // Serializes permission dialogs. Every plugin shares the single global
    // alertStore, so when several plugins request permission at boot they would
    // otherwise overwrite each other's dialog — only the last one stays clickable
    // and a single click resolves all of them. The chain makes each dialog wait
    // for the previous one to finish, showing them one at a time.
    let dialogChain: Promise<unknown> = Promise.resolve()
    // Keys that already waited the full externalDecisionWaitMs without a decision,
    // mapped to cooldown end time: later requests re-read once until it elapses.
    const externalWaitExpired = new Map<string, number>()
    const pendingExternalAnswers = new Map<string, Promise<boolean | undefined>>()

    // Keep the decisions actually delivered to running plugins separate from
    // the read cache. A normal answer resumes its caller. Only a changed or
    // reset answer, or one arriving after a timeout, needs a fresh startup.
    let runtimeDecisions = new Map<string, boolean | undefined>()
    let wakeExternalWait: (() => void) | undefined

    async function needsRuntimeReload(): Promise<boolean> {
        if (!runtimeDecisions.size && !decisions.size) return false
        // A dialog may resolve during the read. Compare only earlier decisions.
        const observed = new Map(runtimeDecisions)
        const cached = new Map(decisions)
        const stored = new Map<string, boolean>()
        try {
            for (const [key, value] of (await deps.read())?.cache ?? []) {
                if (typeof value === 'boolean') stored.set(key, value)
            }
        } catch {
            // A failed read is not a permission reset. Retry on the next check.
            invalidate()
            return false
        }
        for (const [key, value] of cached) {
            if (stored.get(key) !== value) {
                invalidate()
                break
            }
        }
        for (const [key, value] of observed) {
            if (stored.get(key) !== value) return true
        }
        return false
    }

    // Re-reads the shared state (decided on another device) until `key` appears or the
    // wait runs out. Server values win: this side never writes them.
    async function awaitExternalDecision(key: string): Promise<boolean | undefined> {
        const waitMs = deps.externalDecisionWaitMs ?? 0
        const now = Date.now()
        const expiredUntil = externalWaitExpired.get(key)
        const inCooldown = expiredUntil !== undefined && now < expiredUntil
        if (expiredUntil !== undefined && !inCooldown) {
            externalWaitExpired.delete(key)
        }
        const deadline = now + (inCooldown ? 0 : waitMs)
        while (true) {
            try {
                const state = await deps.read()
                for (const [k, v] of state?.cache ?? []) {
                    if (typeof v === 'boolean') decisions.set(k, v)
                }
            } catch {}
            const decided = decisions.get(key)
            if (decided !== undefined) {
                externalWaitExpired.delete(key)
                return decided
            }
            if (Date.now() >= deadline) {
                if (!inCooldown) {
                    externalWaitExpired.set(key, Date.now() + EXTERNAL_WAIT_COOLDOWN_MS)
                }
                return undefined
            }
            // The dialog chain has at most one external waiter. A device's
            // notification wakes it immediately, but only a KV read can grant.
            await new Promise<void>((resolve) => {
                const finish = () => {
                    clearTimeout(timer)
                    wakeExternalWait = undefined
                    resolve()
                }
                const timer = setTimeout(finish, Math.min(2000, deadline - Date.now()))
                wakeExternalWait = finish
            })
        }
    }

    const load = () => loaded ??= (async () => {
        const state = await deps.read()
        for (const [key, value] of state?.cache ?? []) {
            // Decisions are booleans; the numeric `_lastGrantTime` entries of
            // the removed 3-day reconfirm are dropped on the next write.
            if (typeof value === 'boolean') decisions.set(key, value)
        }
    })().catch((err) => {
        loaded = null
        throw err
    })

    // Writes run in order and each sends the map as it is when it runs, so the
    // last write always carries every decision.
    const persist = () => {
        writing = writing.catch(() => {}).then(() => deps.write({ cache: [...decisions] }))
        return writing
    }

    // Like `request`, but also reports whether the answer had to wait for a
    // dialog (this call's or an earlier queued one). A caller holding data it
    // read before asking can tell that the data may be stale by then.
    async function requestDecision(
        pluginName: string,
        scriptHash: string,
        permission: PluginPermission,
        reconfirm: boolean | 'periodically' = false,
    ): Promise<{ granted: boolean, waited: boolean }> {
        // `requestPluginPermission` hands plugins this call with any string.
        if (!pluginPermissions.includes(permission)) return { granted: false, waited: false }
        // Late results from an unloaded iframe belong to the old runtime.
        const runtime = deps.externalDecisionWaitMs ? runtimeDecisions : null
        await load()
        const key = getPluginPermissionKey(scriptHash, permission)

        // 'periodically' grants are permanent: a (code, permission) pair is
        // asked once, matching the Android/extension model. Upstream's 3-day
        // expiry was removed — it re-asked when nothing changed. Per-plugin
        // reset still clears.
        const known = () => reconfirm === true ? undefined : decisions.get(key)

        // Fast path: if the answer is already known, skip the serialization queue
        // entirely so cached/granted permissions never block on a pending dialog.
        const early = known()
        if (early !== undefined) {
            runtime?.set(key, early)
            return { granted: early, waited: false }
        }

        const showDialog = async (): Promise<boolean> => {
            // Re-check under the lock: an earlier queued dialog for the same code
            // may have already granted/denied while we were waiting our turn, so we
            // don't re-prompt.
            const recheck = known()
            if (recheck !== undefined) return recheck
            if (deps.externalDecisionWaitMs) {
                const waitReq = { key, pluginName, permission }
                let external: boolean | undefined = undefined
                deps.onExternalWait?.(waitReq, 'start', undefined)
                try {
                    external = await awaitExternalDecision(key)
                } finally {
                    if (external === undefined) runtime?.set(key, undefined)
                    deps.onExternalWait?.(waitReq, 'end', external)
                }
                if (external !== undefined) return external
            }
            const granted = await deps.confirm(pluginName, permission)
            decisions.set(key, granted)
            await persist()
            if (!granted) await deps.onDenied(pluginName)
            return granted
        }

        // Append to the dialog chain so only one permission dialog is shown at a
        // time. The chain swallows rejections, so a single failure never
        // deadlocks every later permission request.
        const run = dialogChain.catch(() => {}).then(showDialog)
        dialogChain = run.catch(() => {})
        const granted = await run
        runtime?.set(key, granted)
        return { granted, waited: true }
    }

    async function request(
        pluginName: string,
        scriptHash: string,
        permission: PluginPermission,
        reconfirm: boolean | 'periodically' = false,
    ): Promise<boolean> {
        return (await requestDecision(pluginName, scriptHash, permission, reconfirm)).granted
    }

    // Client side (phone/desktop): handles a permission request relayed from the
    // server core. Re-reads the shared state under the dialog lock so a decision
    // already made on another device skips the dialog.
    function answerExternal(
        pluginName: string,
        key: string,
        permission: PluginPermission,
    ): Promise<boolean | undefined> {
        if (!pluginPermissions.includes(permission) || !PERMISSION_KEY_RE.test(key) || !key.endsWith(`_${permission}`)) {
            return Promise.resolve(undefined)
        }
        const existing = pendingExternalAnswers.get(key)
        if (existing) return existing

        const task = (async (): Promise<boolean | undefined> => {
            await load()
            const runDialog = async (): Promise<boolean> => {
                try {
                    const state = await deps.read()
                    for (const [k, v] of state?.cache ?? []) {
                        if (typeof v === 'boolean') decisions.set(k, v)
                    }
                } catch {}
                const known = decisions.get(key)
                if (known !== undefined) return known
                const granted = await deps.confirm(pluginName, permission)
                decisions.set(key, granted)
                await persist()
                if (!granted) await deps.onDenied(pluginName)
                return granted
            }
            const run = dialogChain.catch(() => {}).then(runDialog)
            dialogChain = run.catch(() => {})
            return await run
        })()

        pendingExternalAnswers.set(key, task)
        const cleanup = () => {
            if (pendingExternalAnswers.get(key) === task) {
                pendingExternalAnswers.delete(key)
            }
        }
        task.then(cleanup, cleanup)
        return task
    }

    // Clears every decision for one version of a plugin's code. Returns the
    // permissions that had one.
    async function resetScript(scriptHash: string): Promise<PluginPermission[]> {
        // Read again first: writing back an older copy would drop what another
        // device decided since.
        await writing.catch(() => {})
        invalidate()
        await load()
        const decided = pluginPermissions.filter(permission => decisions.has(getPluginPermissionKey(scriptHash, permission)))
        for (const permission of pluginPermissions) {
            decisions.delete(getPluginPermissionKey(scriptHash, permission))
        }
        await persist()
        return decided
    }

    // The permissions that have a stored decision for this code. Reads the shared
    // state itself, so answers given on another device count too.
    async function decidedPermissions(scriptHash: string): Promise<PluginPermission[]> {
        await writing.catch(() => {})
        const stored = new Map((await deps.read())?.cache ?? [])
        return pluginPermissions.filter(permission => typeof stored.get(getPluginPermissionKey(scriptHash, permission)) === 'boolean')
    }

    async function resetAll() {
        await load()
        decisions.clear()
        writing = writing.catch(() => {}).then(() => deps.remove())
        await writing
    }

    // Drops every in-memory decision so the next request re-reads the shared
    // state. The server core calls it when another device changed that state.
    function invalidate() {
        decisions.clear()
        externalWaitExpired.clear()
        loaded = null
        wakeExternalWait?.()
    }

    function beginRuntime() {
        runtimeDecisions = new Map()
    }

    return { request, requestDecision, answerExternal, resetScript, decidedPermissions, resetAll, invalidate, needsRuntimeReload, beginRuntime }
}
