// Lets code inside the core wait for a server chat job it started (a plugin's
// sendChat) to end. The runner reports every job's end here.

type EndState = 'done' | 'error' | 'aborted'

const waiters = new Map<string, Array<(state: EndState) => void>>()
// A job that ends before anyone waits for it is remembered briefly.
const ended = new Map<string, EndState>()
const ENDED_LIMIT = 50

export function noteCoreJobState(jobId: string, state: string) {
    if (state !== 'done' && state !== 'error' && state !== 'aborted') return
    const list = waiters.get(jobId)
    if (list) {
        waiters.delete(jobId)
        for (const resolve of list) resolve(state)
        return
    }
    ended.set(jobId, state)
    if (ended.size > ENDED_LIMIT) ended.delete(ended.keys().next().value!)
}

export function waitForCoreJob(jobId: string): Promise<EndState> {
    const known = ended.get(jobId)
    if (known) {
        ended.delete(jobId)
        return Promise.resolve(known)
    }
    return new Promise((resolve) => {
        const list = waiters.get(jobId) ?? []
        list.push(resolve)
        waiters.set(jobId, list)
    })
}
