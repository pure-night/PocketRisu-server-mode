import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { get } from 'svelte/store'
import {
    addBadge,
    appendText,
    applyRemoteRequestStatus,
    clearRemoteRequestStatuses,
    clearRemoteRequestStatusesForChat,
    clearStatus,
    computeTokPerSec,
    endStatus,
    isTerminalPhase,
    markPhase,
    prepareRetryStatus,
    recomputeEntry,
    reconcileRemoteRequestStatuses,
    requestStatuses,
    sanitizeRequestStatusSnapshot,
    setStatusTokenCounter,
    startStatus,
    startStatusTimer,
    stopStatusTimer,
    toRequestStatusSnapshot,
    trimSamples,
    type RequestStatusEntry,
    STALL_THRESHOLD_MS,
    TOK_PER_SEC_WINDOW_MS,
    STATUS_ABANDON_MS,
} from './requestStatus'

beforeEach(() => {
    requestStatuses.set(new Map())
    setStatusTokenCounter(null)
})
afterEach(() => {
    stopStatusTimer()
    setStatusTokenCounter(null)
    vi.restoreAllMocks()
    vi.useRealTimers()
})

function makeEntry(over: Partial<RequestStatusEntry> = {}): RequestStatusEntry {
    return {
        id: 'g1',
        kind: 'main',
        label: 'preset',
        phase: 'responding',
        thinkingTokens: 0,
        responseTokens: 0,
        tokPerSec: 0,
        startedAt: 0,
        lastChunkAt: 0,
        badges: [],
        thinkingText: '',
        responseText: '',
        textDirty: false,
        tokenSamples: [],
        ...over,
    }
}

describe('computeTokPerSec', () => {
    it('returns 0 with fewer than two in-window samples', () => {
        expect(computeTokPerSec([], 1000)).toBe(0)
        expect(computeTokPerSec([{ at: 1000, tokens: 5 }], 1000)).toBe(0)
    })

    it('averages over the trailing window', () => {
        // 100 tokens gained over 2s → 50 tok/s
        const samples = [{ at: 0, tokens: 0 }, { at: 2000, tokens: 100 }]
        expect(computeTokPerSec(samples, 2000)).toBe(50)
    })

    it('ignores samples older than the window', () => {
        const samples = [
            { at: 0, tokens: 0 },       // outside a 3s window at now=5000
            { at: 3000, tokens: 30 },
            { at: 5000, tokens: 130 },
        ]
        // in-window = [3000:30, 5000:130] → 100 tokens / 2s = 50
        expect(computeTokPerSec(samples, 5000, TOK_PER_SEC_WINDOW_MS)).toBe(50)
    })

    it('returns 0 when token count did not grow (e.g. paused)', () => {
        const samples = [{ at: 0, tokens: 50 }, { at: 1000, tokens: 50 }]
        expect(computeTokPerSec(samples, 1000)).toBe(0)
    })
})

describe('trimSamples', () => {
    it('drops out-of-window samples', () => {
        const samples = [{ at: 0, tokens: 0 }, { at: 4000, tokens: 40 }]
        expect(trimSamples(samples, 5000, 3000)).toEqual([{ at: 4000, tokens: 40 }])
    })

    it('keeps the latest sample even if everything is out of window', () => {
        const samples = [{ at: 0, tokens: 0 }, { at: 100, tokens: 10 }]
        expect(trimSamples(samples, 10000, 3000)).toEqual([{ at: 100, tokens: 10 }])
    })

    it('returns empty for empty input', () => {
        expect(trimSamples([], 1000)).toEqual([])
    })
})

describe('recomputeEntry', () => {
    it('does not mutate the input entry', () => {
        const e = makeEntry({ tokenSamples: [{ at: 0, tokens: 0 }, { at: 1000, tokens: 50 }] })
        const snapshot = JSON.parse(JSON.stringify(e))
        recomputeEntry(e, 1000)
        expect(e).toEqual(snapshot)
    })

    it('flips a live receiving phase to stalled after the threshold', () => {
        const e = makeEntry({ phase: 'responding', lastChunkAt: 0 })
        const re = recomputeEntry(e, STALL_THRESHOLD_MS + 1)
        expect(re.phase).toBe('stalled')
    })

    it('does not flip connecting to stalled (no chunk expected yet)', () => {
        const e = makeEntry({ phase: 'connecting', lastChunkAt: 0 })
        const re = recomputeEntry(e, STALL_THRESHOLD_MS + 1)
        expect(re.phase).toBe('connecting')
    })

    it('leaves terminal entries frozen', () => {
        const e = makeEntry({ phase: 'done', lastChunkAt: 0, tokPerSec: 42 })
        const re = recomputeEntry(e, STALL_THRESHOLD_MS + 9999)
        expect(re).toBe(e)
    })
})

describe('isTerminalPhase', () => {
    it('classifies terminal vs live', () => {
        expect(isTerminalPhase('done')).toBe(true)
        expect(isTerminalPhase('failed')).toBe(true)
        expect(isTerminalPhase('aborted')).toBe(true)
        expect(isTerminalPhase('connecting')).toBe(false)
        expect(isTerminalPhase('stalled')).toBe(false)
    })
})

describe('publish API', () => {
    it('startStatus creates an entry', () => {
        startStatus('g1', { kind: 'main', label: 'gpt', chatId: 'c1', now: 100 })
        const e = get(requestStatuses).get('g1')!
        expect(e.phase).toBe('connecting')
        expect(e.label).toBe('gpt')
        expect(e.chatId).toBe('c1')
        expect(e.startedAt).toBe(100)
    })

    it('markPhase increments retryAttempt only on retrying', () => {
        startStatus('g1', { kind: 'main', label: 'x', now: 0 })
        markPhase('g1', 'thinking', 10)
        expect(get(requestStatuses).get('g1')!.retryAttempt).toBeUndefined()
        markPhase('g1', 'retrying', 20)
        markPhase('g1', 'retrying', 30)
        expect(get(requestStatuses).get('g1')!.retryAttempt).toBe(2)
    })

    it('appendText accumulates thinking and response text separately', () => {
        startStatus('g1', { kind: 'main', label: 'x', now: 0 })
        appendText('g1', { thinking: 'ab' }, 10)
        appendText('g1', { response: 'cd' }, 20)
        appendText('g1', { response: 'ef' }, 30)
        const e = get(requestStatuses).get('g1')!
        expect(e.thinkingText).toBe('ab')
        expect(e.responseText).toBe('cdef')
        expect(e.textDirty).toBe(true)
    })

    it('appendText sets phase from the kind of text (thinking → responding)', () => {
        startStatus('g1', { kind: 'main', label: 'x', now: 0 })
        appendText('g1', { thinking: 'a' }, 10)
        expect(get(requestStatuses).get('g1')!.phase).toBe('thinking')
        appendText('g1', { response: 'b' }, 20)
        expect(get(requestStatuses).get('g1')!.phase).toBe('responding')
    })

    it('appendText recovers from stalled when a chunk resumes', () => {
        startStatus('g1', { kind: 'main', label: 'x', now: 0 })
        appendText('g1', { response: 'a' }, 10)
        // Simulate the tick flipping it to stalled on a quiet gap.
        markPhase('g1', 'stalled', 20)
        expect(get(requestStatuses).get('g1')!.phase).toBe('stalled')
        // Next chunk must restore the live phase.
        appendText('g1', { response: 'b' }, 30)
        expect(get(requestStatuses).get('g1')!.phase).toBe('responding')
    })

    it('appendText is a no-op on a terminal entry', () => {
        startStatus('g1', { kind: 'main', label: 'x', now: 0 })
        endStatus('g1', 'done', { now: 10 })
        appendText('g1', { response: 'late' }, 20)
        const e = get(requestStatuses).get('g1')!
        expect(e.phase).toBe('done')
        expect(e.responseText).toBe('')
    })

    it('addBadge replaces a badge with the same key', () => {
        startStatus('g1', { kind: 'main', label: 'x', now: 0 })
        addBadge('g1', { key: 'cache', text: 'hit 1k' })
        addBadge('g1', { key: 'cache', text: 'hit 12k' })
        const e = get(requestStatuses).get('g1')!
        expect(e.badges).toHaveLength(1)
        expect(e.badges[0].text).toBe('hit 12k')
    })

    it('endStatus sets terminal phase and reconciles usage', () => {
        startStatus('g1', { kind: 'main', label: 'x', now: 0 })
        appendText('g1', { response: 'hi' }, 10)
        endStatus('g1', 'done', { now: 100, usage: { responseTokens: 999, thinkingTokens: 3 } })
        const e = get(requestStatuses).get('g1')!
        expect(e.phase).toBe('done')
        expect(e.responseTokens).toBe(999)
        expect(e.thinkingTokens).toBe(3)
    })

    it('markPhase does not regress out of a terminal phase', () => {
        startStatus('g1', { kind: 'main', label: 'x', now: 0 })
        endStatus('g1', 'done', { now: 10 })
        markPhase('g1', 'responding', 20)
        expect(get(requestStatuses).get('g1')!.phase).toBe('done')
    })

    it('helpers are no-ops on an unknown id (no throw)', () => {
        expect(() => markPhase('nope', 'thinking', 0)).not.toThrow()
        expect(() => appendText('nope', { response: 'x' }, 0)).not.toThrow()
        expect(() => addBadge('nope', { key: 'k', text: 't' })).not.toThrow()
        expect(() => endStatus('nope', 'failed', { now: 0 })).not.toThrow()
        expect(get(requestStatuses).size).toBe(0)
    })

    it('clearStatus removes an entry', () => {
        startStatus('g1', { kind: 'main', label: 'x', now: 0 })
        clearStatus('g1')
        expect(get(requestStatuses).has('g1')).toBe(false)
    })
})

describe('tick-time tokenization', () => {
    it('recounts accumulated text with the injected tokenizer on tick', async () => {
        // A fake tokenizer: 1 token per 2 chars (distinct from the char/4
        // fallback) so we can prove the injected counter is used.
        // Realistic startedAt: the real tick's Date.now() must not exceed the
        // abandon cap, which a now:0 startedAt would trigger immediately.
        const t0 = Date.now()
        setStatusTokenCounter(async (text) => Math.ceil(text.length / 2))
        startStatus('g1', { kind: 'main', label: 'x', now: t0 })
        appendText('g1', { thinking: 'aaaa', response: 'bbbbbb' }, t0) // 4 / 6 chars

        // Drive the async tokenize pass directly (the timer would call it).
        startStatusTimer()
        await vi.waitFor(() => {
            const e = get(requestStatuses).get('g1')!
            expect(e.thinkingTokens).toBe(2)  // 4/2
            expect(e.responseTokens).toBe(3)  // 6/2
            expect(e.textDirty).toBe(false)
        })
    })

    it('falls back to char/4 estimate when no tokenizer is registered', async () => {
        const t0 = Date.now()
        setStatusTokenCounter(null)
        startStatus('g1', { kind: 'main', label: 'x', now: t0 })
        appendText('g1', { response: 'abcdefgh' }, t0) // 8 chars → 8/4 = 2
        startStatusTimer()
        await vi.waitFor(() => {
            expect(get(requestStatuses).get('g1')!.responseTokens).toBe(2)
        })
    })

    it('endStatus does a final recount when no usage is provided', async () => {
        setStatusTokenCounter(async (text) => text.length) // 1 token/char
        startStatus('g1', { kind: 'main', label: 'x', now: 0 })
        appendText('g1', { response: 'hello' }, 10)
        endStatus('g1', 'done', { now: 20 }) // no usage → final recount
        await vi.waitFor(() => {
            expect(get(requestStatuses).get('g1')!.responseTokens).toBe(5)
        })
    })

    it('endStatus usage wins over the final recount', async () => {
        setStatusTokenCounter(async (text) => text.length)
        startStatus('g1', { kind: 'main', label: 'x', now: 0 })
        appendText('g1', { response: 'hello' }, 10)
        endStatus('g1', 'done', { now: 20, usage: { responseTokens: 42 } })
        const e = get(requestStatuses).get('g1')!
        expect(e.responseTokens).toBe(42)
    })

    it('final recount does not clobber a restarted request (retry reuses id)', async () => {
        // Slow tokenizer so the recount is still in flight when the retry restarts.
        let release!: () => void
        const gate = new Promise<void>((r) => { release = r })
        setStatusTokenCounter(async (text) => { await gate; return text.length })
        startStatus('g1', { kind: 'main', label: 'x', now: 0 })
        appendText('g1', { response: 'aaaaa' }, 10)  // 5 chars
        endStatus('g1', 'done', { now: 20 })          // triggers finalRecount (pending on gate)
        // Retry reuses the same id: restart, accumulate different text.
        startStatus('g1', { kind: 'main', label: 'x', now: 30 })
        appendText('g1', { response: 'bb' }, 40)
        release()                                      // stale recount resolves now
        await new Promise((r) => setTimeout(r, 0))
        // The stale recount (5) must NOT overwrite the live restarted entry.
        const e = get(requestStatuses).get('g1')!
        expect(e.phase).toBe('responding')
        expect(e.responseText).toBe('bb')
        expect(e.responseTokens).not.toBe(5)
    })
})

describe('render timer', () => {
    it('starts on startStatus and self-stops once entries are terminal', () => {
        vi.useFakeTimers()
        const setSpy = vi.spyOn(globalThis, 'setInterval')
        const clearSpy = vi.spyOn(globalThis, 'clearInterval')

        startStatus('g1', { kind: 'main', label: 'x', now: Date.now() })
        expect(setSpy).toHaveBeenCalledTimes(1)

        // Idempotent: a second start does not arm a second timer.
        startStatusTimer()
        expect(setSpy).toHaveBeenCalledTimes(1)

        endStatus('g1', 'done', { now: Date.now() })
        vi.advanceTimersByTime(500) // one tick: sees no live entries → stops
        expect(clearSpy).toHaveBeenCalled()
    })

    it('drops a never-ending (hung) non-terminal entry past the abandon cap, so the timer stops', () => {
        vi.useFakeTimers()
        const clearSpy = vi.spyOn(globalThis, 'clearInterval')
        const start = Date.now()
        startStatus('g1', { kind: 'main', label: 'x', now: start })
        markPhase('g1', 'responding', start)
        // No further chunks, no endStatus, no abort — simulate a hung request.
        vi.advanceTimersByTime(STATUS_ABANDON_MS + 1000)
        expect(get(requestStatuses).has('g1')).toBe(false) // entry dropped
        expect(clearSpy).toHaveBeenCalled()                // timer self-stopped
    })

    it('exempts background entries from the abandon cull (jobs run up to 65min)', () => {
        vi.useFakeTimers()
        const start = Date.now()
        startStatus('g1', { kind: 'main', label: 'x', phase: 'background', now: start })
        vi.advanceTimersByTime(STATUS_ABANDON_MS + 60_000)
        // Still there — the reattached job's own poll deadline is its GC.
        expect(get(requestStatuses).get('g1')?.phase).toBe('background')
    })
})

describe('remote status snapshot & reconciliation (server mode)', () => {
    it('strips raw text buffers and arbitrary secret/request fields from snapshots', () => {
        startStatus('g1', { kind: 'main', label: 'Claude Sonnet', chatId: 'chat-1', now: 1000 })
        appendText('g1', { thinking: 'secret chain of thought', response: 'private reply body' }, 1100)
        addBadge('g1', { key: 'cache', text: 'hit 12k' })
        const raw = {
            ...toRequestStatusSnapshot(get(requestStatuses).get('g1')!),
            thinkingText: 'secret',
            responseText: 'private',
            apiKey: 'sk-secret',
            headers: { authorization: 'Bearer secret' },
            messages: [{ role: 'user', content: 'hi' }],
        }
        const snap = sanitizeRequestStatusSnapshot(raw)!
        expect(snap).toMatchObject({
            id: 'g1',
            kind: 'main',
            label: 'Claude Sonnet',
            chatId: 'chat-1',
            phase: 'responding',
            badges: [{ key: 'cache', text: 'hit 12k' }],
        })
        const json = JSON.stringify(snap)
        expect(json).not.toContain('secret')
        expect(json).not.toContain('private')
        expect(json).not.toContain('authorization')
        expect(json).not.toContain('messages')
    })

    it('respects manual dismiss for the same run, allows newer runs, and reconciles stale live statuses', () => {
        startStatus('local', { kind: 'translate', label: 'local', now: 100 })
        const snap = sanitizeRequestStatusSnapshot({
            id: 'r1', kind: 'main', label: 'Model A', chatId: 'chat-1',
            phase: 'responding', thinkingTokens: 10, responseTokens: 42, tokPerSec: 18.5,
            startedAt: 5000, lastChunkAt: 5500, retryAttempt: 2,
            badges: [{ key: 'cache', text: 'hit 4k' }],
        })!
        applyRemoteRequestStatus(snap, 5500)
        expect(get(requestStatuses).get('r1')).toMatchObject({
            label: 'Model A', responseTokens: 42, tokPerSec: 18.5, retryAttempt: 2,
            badges: [{ key: 'cache', text: 'hit 4k' }],
        })

        // Manual dismiss suppresses further updates for the same startedAt, but a newer run reappears.
        clearStatus('r1')
        applyRemoteRequestStatus({ ...snap, responseTokens: 50 }, 5600)
        expect(get(requestStatuses).has('r1')).toBe(false)
        applyRemoteRequestStatus({ ...snap, startedAt: 6000, responseTokens: 5 }, 6100)
        expect(get(requestStatuses).get('r1')?.responseTokens).toBe(5)

        // Terminal remote status survives live reconciliation; stale live remote status is dropped; local stays.
        const doneSnap = sanitizeRequestStatusSnapshot({
            id: 'r-done', kind: 'main', label: 'Done', chatId: 'chat-2',
            phase: 'done', thinkingTokens: 0, responseTokens: 12, tokPerSec: 0,
            startedAt: 5000, lastChunkAt: 5200, badges: [],
        })!
        applyRemoteRequestStatus(doneSnap, 5200)
        reconcileRemoteRequestStatuses(new Set())
        expect(get(requestStatuses).has('r1')).toBe(false)
        expect(get(requestStatuses).has('r-done')).toBe(true)
        expect(get(requestStatuses).has('local')).toBe(true)

        // Chat-scoped and full remote clear leave local entries intact.
        applyRemoteRequestStatus({ ...snap, startedAt: 7000 }, 7100)
        clearRemoteRequestStatusesForChat('chat-1')
        expect(get(requestStatuses).has('r1')).toBe(false)
        clearRemoteRequestStatuses({ includeTerminal: true })
        expect(get(requestStatuses).has('r-done')).toBe(false)
        expect(get(requestStatuses).has('local')).toBe(true)
    })

    it('excludes remote entries from local 400ms tick recomputation, stall flips, abandon GC, and timer survival', () => {
        vi.useFakeTimers()
        const clearSpy = vi.spyOn(globalThis, 'clearInterval')
        const t0 = Date.now()

        // Mirror a live remote entry with empty local tokenSamples and non-zero core tok/s.
        const remoteSnap = sanitizeRequestStatusSnapshot({
            id: 'remote-1', kind: 'main', label: 'Remote Model', chatId: 'chat-r',
            phase: 'responding', thinkingTokens: 4, responseTokens: 32, tokPerSec: 27.5,
            startedAt: t0 - 5000, lastChunkAt: t0 - 4000, badges: [],
        })!
        applyRemoteRequestStatus(remoteSnap, t0)

        // Start a local request so the 400ms tick timer runs while the remote entry is present.
        startStatus('local-1', { kind: 'translate', label: 'Local', now: t0 })

        // Advance well past STALL_THRESHOLD_MS: remote entry must keep its phase and tokPerSec.
        vi.advanceTimersByTime(STALL_THRESHOLD_MS + 1000)
        const afterStall = get(requestStatuses).get('remote-1')!
        expect(afterStall.phase).toBe('responding')
        expect(afterStall.tokPerSec).toBe(27.5)

        // Advance past STATUS_ABANDON_MS: local hung entry is GC'd, remote entry survives untouched,
        // and the local timer stops even though the remote entry is still non-terminal.
        vi.advanceTimersByTime(STATUS_ABANDON_MS + 1000)
        expect(get(requestStatuses).has('local-1')).toBe(false)
        const afterAbandon = get(requestStatuses).get('remote-1')!
        expect(afterAbandon.phase).toBe('responding')
        expect(afterAbandon.tokPerSec).toBe(27.5)
        expect(clearSpy).toHaveBeenCalled()
    })

    it('prepareRetryStatus updates label and clears attempt buffers while preserving startedAt and retryAttempt', () => {
        startStatus('g-retry', { kind: 'main', label: 'Primary', now: 1000 })
        appendText('g-retry', { response: 'partial' }, 1100)
        addBadge('g-retry', { key: 'cache', text: 'hit 1k' })
        markPhase('g-retry', 'retrying', 1200)
        prepareRetryStatus('g-retry', { label: 'Fallback', now: 1300 })

        const e = get(requestStatuses).get('g-retry')!
        expect(e.label).toBe('Fallback')
        expect(e.startedAt).toBe(1000)
        expect(e.phase).toBe('retrying')
        expect(e.retryAttempt).toBe(1)
        expect(e.responseText).toBe('')
        expect(e.responseTokens).toBe(0)
        expect(e.badges).toEqual([])
    })
})
