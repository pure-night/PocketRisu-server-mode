import { afterEach, expect, test, vi } from 'vitest'
import { createCoreCallHost } from './coreCallHost'

afterEach(() => { vi.useRealTimers() })

const settle = () => new Promise((r) => setTimeout(r, 5))
const viewer = () => ({ chaId: 'a', chatId: 'b' })

test('an answer missed while the page was away is sent again', async () => {
    const sent: any[] = []
    const host = createCoreCallHost((m) => sent.push(m))
    host.handle('double', async (n) => n * 2)
    host.receive({ op: 'call', id: '1', name: 'double', args: 4 }, viewer)
    await settle()
    expect(sent).toEqual([{ op: 'call-answer', id: '1', seq: 0, kind: 'answer', data: 8, last: true }])
    host.phoneGone()
    host.receive({ op: 'call-resume', id: '1', seen: 0 }, viewer)
    expect(sent).toHaveLength(2)
    host.receive({ op: 'call-stop', id: '1' }, viewer)
    host.receive({ op: 'call-resume', id: '1', seen: 0 }, viewer)
    expect(sent[2]).toMatchObject({ kind: 'lost', last: true })
})

test('a stream arrives piece by piece and resumes after the last piece seen', async () => {
    const sent: any[] = []
    const host = createCoreCallHost((m) => sent.push(m))
    host.handle('model', async () => ({ type: 'streaming', result: new ReadableStream({
        start(c) { c.enqueue({ '0': 'a' }); c.enqueue({ '0': 'ab' }); c.close() },
    }) }))
    host.receive({ op: 'call', id: '1', name: 'model', args: {} }, viewer)
    await settle()
    expect(sent.map((m) => m.kind)).toEqual(['answer', 'chunk', 'chunk', 'end'])
    host.receive({ op: 'call-resume', id: '1', seen: 2 }, viewer)
    expect(sent.slice(4).map((m) => m.seq)).toEqual([2, 3])
})

test('stopping and a page that stays away both cancel the work', async () => {
    vi.useFakeTimers()
    const signals: AbortSignal[] = []
    const host = createCoreCallHost(() => {})
    host.handle('wait', (_a, { signal }) => { signals.push(signal); return new Promise(() => {}) })
    host.receive({ op: 'call', id: '1', name: 'wait' }, viewer)
    host.receive({ op: 'call', id: '2', name: 'wait' }, viewer)
    host.receive({ op: 'call-stop', id: '1' }, viewer)
    expect(signals.map((s) => s.aborted)).toEqual([true, false])
    host.phoneGone()
    vi.advanceTimersByTime(10 * 60_000)
    expect(signals[1].aborted).toBe(true)
})
