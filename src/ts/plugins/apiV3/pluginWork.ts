// Requests the plugins make on their own, so the core page is not reloaded
// while one of them is still working.
const WORK_METHODS = new Set(['nativeFetch', 'risuFetch', 'runLLMModel'])

// One task is often several requests in a row (analyze, then draw, then save).
const GAP_MS = 60_000
const MAX_AGE_MS = 15 * 60_000
// A plugin that only looks at the status never reads the body, which leaves it
// open. Such a request counts as ended once the plugin asked for nothing more
// for this long.
const UNREAD_MS = 10_000

interface PluginWork { at: number, unreadSince?: number }
/** Ends the request. `unread` tells whether its body waits for the plugin. */
export type EndPluginWork = (() => void) & { unread: (waits: boolean) => void }

const started = new Set<PluginWork>()
const ended = new WeakSet<PluginWork>()
let lastEndedAt = -Infinity

export function beginPluginWork(method: string | undefined): EndPluginWork | undefined {
    if (!method || !WORK_METHODS.has(method)) return undefined
    const work: PluginWork = { at: Date.now() }
    started.add(work)
    return Object.assign(() => {
        if (started.delete(work)) lastEndedAt = Date.now()
    }, {
        unread(waits: boolean) {
            work.unreadSince = waits ? Date.now() : undefined
            // The plugin went on reading after all.
            if (!waits && ended.delete(work)) started.add(work)
        },
    })
}

function endUnread(): void {
    const now = Date.now()
    for (const work of started) {
        if (work.unreadSince === undefined || now - work.unreadSince < UNREAD_MS) continue
        started.delete(work)
        ended.add(work)
        lastEndedAt = Math.max(lastEndedAt, work.unreadSince)
    }
}

/** How long ago the last request ended; undefined when there was none. */
export function sincePluginWork(): number | undefined {
    endUnread()
    return lastEndedAt === -Infinity ? undefined : Date.now() - lastEndedAt
}

/** Whether a request made at or after this time is still running. */
export function hasPluginRequestSince(time: number): boolean {
    endUnread()
    for (const work of started) if (work.at >= time) return true
    return false
}

export function isPluginWorking(): boolean {
    endUnread()
    const now = Date.now()
    for (const work of started) if (now - work.at >= MAX_AGE_MS) started.delete(work)
    return started.size > 0 || now - lastEndedAt < GAP_MS
}
