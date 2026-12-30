// The core's side of coreCalls.ts: runs a call and keeps its answers until the
// page has them, so a phone that was away for a moment still gets them.

export type CoreCallHandler = (args: any, context: {
    signal: AbortSignal
    // The chat open on the page, null when none is.
    viewer: { chaId: string; chatId: string } | null
}) => Promise<unknown>

type Call = { controller: AbortController; out: Record<string, unknown>[]; ended: boolean }

const KEEP_MS = 5 * 60_000

export function createCoreCallHost(send: (msg: Record<string, unknown>) => void) {
    const handlers = new Map<string, CoreCallHandler>()
    const calls = new Map<string, Call>()
    let goneTimer: ReturnType<typeof setTimeout> | null = null

    const drop = (id: string) => {
        const call = calls.get(id)
        calls.delete(id)
        if (call && !call.ended) call.controller.abort()
    }

    async function run(id: string, name: string, args: unknown, viewer: { chaId: string; chatId: string } | null) {
        const call: Call = { controller: new AbortController(), out: [], ended: false }
        calls.set(id, call)
        const tell = (msg: Record<string, unknown>, last = false) => {
            if (calls.get(id) !== call) return
            const full = { op: 'call-answer', id, seq: call.out.length, ...msg, last }
            call.out.push(full)
            if (last) call.ended = true
            send(full)
        }
        try {
            const handler = handlers.get(name)
            if (!handler) throw new Error(`Unknown call: ${name}`)
            const answer: any = await handler(args, { signal: call.controller.signal, viewer })
            const stream = answer?.type === 'streaming' && answer.result instanceof ReadableStream ? answer.result as ReadableStream : null
            if (!stream) {
                tell({ kind: 'answer', data: answer ?? null }, true)
                return
            }
            tell({ kind: 'answer', data: { ...answer, result: null } })
            const reader = stream.getReader()
            const stop = () => { void reader.cancel().catch(() => {}) }
            call.controller.signal.addEventListener('abort', stop, { once: true })
            for (;;) {
                const { done, value } = await reader.read()
                if (done) break
                tell({ kind: 'chunk', data: value })
            }
            tell({ kind: 'end' }, true)
        } catch (err) {
            tell({ kind: 'error', error: String((err as Error)?.message ?? err) }, true)
        }
    }

    return {
        handle(name: string, handler: CoreCallHandler) {
            handlers.set(name, handler)
        },
        // True when the message was about a call.
        receive(msg: any, viewer: () => { chaId: string; chatId: string } | null): boolean {
            if (typeof msg?.id !== 'string' || typeof msg.op !== 'string' || !msg.op.startsWith('call')) return false
            if (goneTimer) {
                clearTimeout(goneTimer)
                goneTimer = null
            }
            if (msg.op === 'call') {
                if (!calls.has(msg.id)) void run(msg.id, String(msg.name), msg.args, viewer())
            } else if (msg.op === 'call-stop') {
                drop(msg.id)
            } else if (msg.op === 'call-resume') {
                const call = calls.get(msg.id)
                if (!call) send({ op: 'call-answer', id: msg.id, kind: 'lost', last: true })
                else for (const out of call.out.slice(Number(msg.seen) || 0)) send(out)
            } else return false
            return true
        },
        phoneGone() {
            if (goneTimer || calls.size === 0) return
            goneTimer = setTimeout(() => {
                goneTimer = null
                for (const id of [...calls.keys()]) drop(id)
            }, KEEP_MS)
        },
    }
}
