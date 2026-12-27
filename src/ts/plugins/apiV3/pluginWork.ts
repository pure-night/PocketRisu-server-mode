// Requests the plugins make on their own, so the core page is not reloaded
// while one of them is still working.
const WORK_METHODS = new Set(['nativeFetch', 'risuFetch', 'runLLMModel'])

// One task is often several requests in a row (analyze, then draw, then save).
const GAP_MS = 60_000
// A response the plugin never reads to the end stays open.
const MAX_AGE_MS = 15 * 60_000

const started = new Set<{ at: number }>()
let lastEndedAt = -Infinity

export function beginPluginWork(method: string | undefined): (() => void) | undefined {
    if (!method || !WORK_METHODS.has(method)) return undefined
    const work = { at: Date.now() }
    started.add(work)
    return () => {
        if (started.delete(work)) lastEndedAt = Date.now()
    }
}

/** How long ago the last request ended; undefined when there was none. */
export function sincePluginWork(): number | undefined {
    return lastEndedAt === -Infinity ? undefined : Date.now() - lastEndedAt
}

/** Whether a request made at or after this time is still running. */
export function hasPluginRequestSince(time: number): boolean {
    for (const work of started) if (work.at >= time) return true
    return false
}

export function isPluginWorking(): boolean {
    const now = Date.now()
    for (const work of started) if (now - work.at >= MAX_AGE_MS) started.delete(work)
    return started.size > 0 || now - lastEndedAt < GAP_MS
}
