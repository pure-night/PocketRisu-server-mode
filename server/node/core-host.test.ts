import { afterEach, beforeEach, expect, it, test, vi } from 'vitest'
import express from 'express'
import { once } from 'node:events'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { createServer, get as httpGet, type IncomingMessage, type Server } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createGunzip } from 'node:zlib'
import { WebSocket } from 'ws'
import pkg from './core-host.cjs'

let server: Server
let host: ReturnType<typeof pkg.createCoreHost>
let core: WebSocket
let savePath: string
let base: string
const drafts = new Map<string, Buffer>()
const submissionId = 'a19e405f-5fa3-4aef-b082-db37a1458a7f'
const draftKey = 'drafts/char/chat'

async function connect(jobs: string[]) {
    core = new WebSocket(base.replace('http:', 'ws:') + '/ws')
    await once(core, 'open')
    core.send(JSON.stringify({ type: 'hello', key: host.getCoreKey(), jobs }))
    const [ack] = await once(core, 'message')
    return JSON.parse(ack.toString())
}

beforeEach(async () => {
    savePath = mkdtempSync(join(tmpdir(), 'core-host-test-'))
    drafts.clear()
    drafts.set(draftKey, Buffer.from(JSON.stringify({ m: 'hello', t: '', submissionId })))
    host = pkg.createCoreHost({
        savePath, checkAuth: async () => true, logger: {},
        draftStore: { get: drafts.get.bind(drafts), remove: drafts.delete.bind(drafts) },
        getActiveChat: () => drafts.get('config/active-chat'),
    })
    const app = express()
    host.attachRoutes(app)
    server = createServer(app)
    host.attachWebSocket(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const addr = server.address()
    if (!addr || typeof addr === 'string') throw new Error('Missing test listener')
    base = `http://127.0.0.1:${addr.port}/api/core`
    await connect([])
})

afterEach(async () => {
    core.terminate()
    server.closeAllConnections()
    await new Promise<void>(resolve => server.close(() => resolve()))
    rmSync(savePath, { recursive: true, force: true })
})

const status = async () => (await fetch(`${base}/status`)).json()
const send = (signal?: AbortSignal) => fetch(`${base}/send`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, signal,
    body: JSON.stringify({ chaId: 'char', chatId: 'chat', text: 'hello', waitForInput: true, submissionId }),
})

function receiveCoreMessage(predicate: (msg: Record<string, any>) => boolean): Promise<Record<string, any>> {
    return new Promise((resolve) => {
        const onMsg = (frame: any) => {
            const parsed = JSON.parse(frame.toString())
            if (predicate(parsed)) {
                core.off('message', onMsg)
                resolve(parsed)
            }
        }
        core.on('message', onMsg)
    })
}

it('dispatches body retranslation separately from draft translation and never writes a chat', async () => {
    const request = receiveCoreMessage(m => m.type === 'preview')
    const reply = fetch(base + '/translate-body', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chaId: 'char', chatId: 'chat', text: 'Hello', index: 1, messageId: 'm', regenerate: true }),
    })
    const msg = await request
    expect(msg.bodyTranslation).toEqual({ index: 1, messageId: 'm', regenerate: true })
    expect(msg.translateReverse).toBeUndefined()
    core.send(JSON.stringify({ type: 'preview-result', requestId: msg.requestId, ok: true, prompt: { value: '안녕', fresh: true } }))
    expect(await (await reply).json()).toEqual({ ok: true, translation: '안녕', fresh: true })
    expect((await status()).jobs).toHaveLength(0)
    expect(drafts.has(draftKey)).toBe(true)
})

it('forwards a message preview without inserting an empty input', async () => {
    const request = receiveCoreMessage(m => m.type === 'preview')
    const reply = fetch(base + '/preview', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chaId: 'char', chatId: 'chat', messagesOnly: true }),
    })
    const msg = await request
    expect(msg.messagesOnly).toBe(true)
    expect(msg.text).toBeUndefined()
    core.send(JSON.stringify({ type: 'preview-result', requestId: msg.requestId, ok: true, prompt: [] }))
    expect(await (await reply).json()).toEqual({ ok: true, prompt: [] })
    expect((await status()).jobs).toHaveLength(0)
})

it('passes summary context on non-message translation requests', async () => {
    const request = receiveCoreMessage(m => m.type === 'preview')
    const bodyTranslation = { index: -1, messageId: '', summary: true, regenerate: true }
    const reply = fetch(base + '/translate-body', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chaId: 'char', chatId: 'chat', text: 'summary', ...bodyTranslation }),
    })
    const msg = await request
    expect(msg.bodyTranslation).toEqual(bodyTranslation)
    core.send(JSON.stringify({ type: 'preview-result', requestId: msg.requestId, ok: true, prompt: { value: 'ok', fresh: true } }))
    expect((await reply).ok).toBe(true)
})

it('sends a draft to the core translator without creating a chat job or clearing the draft', async () => {
    const request = receiveCoreMessage(m => m.type === 'preview')
    const reply = fetch(`${base}/translate-input`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chaId: 'char', chatId: 'chat', text: '안녕', reverse: true }),
    })
    const message = await request
    expect(message).toMatchObject({ text: '안녕', translateReverse: true, chatId: 'chat' })
    core.send(JSON.stringify({ type: 'preview-result', requestId: message.requestId, ok: true, prompt: 'Hello' }))
    expect(await (await reply).json()).toEqual({ ok: true, translation: 'Hello' })
    expect((await status()).jobs).toHaveLength(0)
    expect(drafts.has(draftKey)).toBe(true)
})

async function receiveJob() {
    const msg = await receiveCoreMessage((m) => m.type === 'send' || m.type === 'batch')
    return msg.jobId as string
}

it('acknowledges only the matching multisend draft on dispatch, never a rejected batch', async () => {
    const submit = (items: string[]) => fetch(base + '/batch', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind: 'multisend', chaId: 'char', chatId: 'chat', items, submissionId }),
    })
    expect((await submit([])).status).toBe(400)
    expect(drafts.has(draftKey)).toBe(true)
    expect((await submit(['one', 'two'])).status).toBe(200)
    expect(drafts.has(draftKey)).toBe(false)
    expect((await status()).jobs[0].savedSubmissionId).toBe(submissionId)
})

it.each(['po', 'multisend'])('does not discard a draft during %s with a different owner', async kind => {
    const result = await fetch(base + '/batch', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ kind, chaId: 'char', chatId: 'chat', items: ['hi'], content: 'msgid "hi"',
            submissionId: kind === 'po' ? submissionId : 'x'.repeat(36) }),
    })
    expect(result.status).toBe(200)
    expect(drafts.has(draftKey)).toBe(true)
})

it('waits for a piped manual trigger and acknowledges a completed command independently of HTTP', async () => {
    const next = receiveCoreMessage(m => m.type === 'send')
    const reply = fetch(base + '/send', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chaId: 'char', chatId: 'chat', mode: 'trigger',
            trigger: { kind: 'manual', key: 'test' }, waitForTrigger: true, submissionId }),
    })
    const { jobId, trigger } = await next
    expect(trigger.key).toBe('test')
    expect((await status()).jobs).toContainEqual(expect.objectContaining({ jobId, manualTrigger: true }))
    expect(drafts.has(draftKey)).toBe(true)
    core.send(JSON.stringify({ type: 'job', jobId, state: 'done' }))
    expect(await (await reply).json()).toEqual({ jobId, state: 'done' })
    expect(drafts.has(draftKey)).toBe(false)
})

it('keeps the separate continuation target when a phone reconnects mid-stream', async () => {
    const target = { chaId: 'char', chatId: 'chat' }
    const next = receiveJob()
    await fetch(`${base}/send`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ...target, mode: 'continue', text: '' }),
    })
    const jobId = await next
    async function readStream(onOpen?: () => void, skip = 0) {
        const response = await fetch(`${base}/events`, { signal: AbortSignal.timeout(3000) })
        const reader = response.body!.pipeThrough(new TextDecoderStream()).getReader()
        try {
            onOpen?.()
            let pending = ''
            while (true) {
                const chunk = await reader.read()
                if (chunk.done) throw new Error('missing stream event')
                const lines = (pending + chunk.value).split('\n')
                pending = lines.pop()!
                for (const line of lines) {
                    if (!line.startsWith('data:')) continue
                    const event = JSON.parse(line.slice(5))
                    if (event.type === 'stream' && skip-- <= 0) return event
                }
            }
        } finally {
            await reader.cancel()
        }
    }
    const stream = { type: 'stream', ...target, jobId, text: 'new reply', separateContinuation: true }
    expect(await readStream(() => core.send(JSON.stringify(stream)))).toMatchObject(stream)
    expect(await readStream()).toMatchObject(stream)
    // Same text, now complete: sent once, and kept for the next page.
    expect(await readStream(() => core.send(JSON.stringify({ ...stream, complete: true })), 1))
        .toMatchObject({ from: stream.text.length, append: '', complete: true })
    expect(await readStream()).toMatchObject({ ...stream, complete: true })
    // Once the chat is saved the old text is not replayed; new text is sent in full.
    host.broadcastDbEvent({ type: 'chat-updated', ...target, chatIndex: 0 }, 'core')
    expect(await readStream(() => core.send(JSON.stringify({ ...stream, text: 'new reply, next' }))))
        .toMatchObject({ text: 'new reply, next' })
})

it('forwards only room identity to the core, including an explicit return Home', async () => {
    const target = { chaId: 'char', chatId: 'room' }
    for (const value of [target, null]) {
        drafts.set('config/active-chat', Buffer.from(JSON.stringify(value && { ...value, scroll: 500 })))
        const next = once(core, 'message')
        host.notifyActiveChat()
        expect(JSON.parse((await next)[0].toString())).toEqual({ type: 'active-chat', target: value })
    }
})

it('gives the core the new revision after a client wrote the whole database', async () => {
    const next = once(core, 'message')
    host.notifyDbReplaced(null)
    host.notifyDbReplaced('new')
    expect(JSON.parse((await next)[0].toString())).toEqual({ type: 'db-etag', etag: 'new' })
})

it('rejects an early failure instead of confirming a draft that never reached storage', async () => {
    const response = send()
    const jobId = await receiveJob()
    core.send(JSON.stringify({ type: 'job', jobId, state: 'error', error: 'input save failed' }))
    expect((await response).status).toBe(503)
    expect(await (await response).json()).toMatchObject({ jobId, error: 'input save failed' })
    expect(drafts.has(draftKey)).toBe(true)
})

it('keeps the draft and releases the waiting submission on stop before input is saved', async () => {
    const response = send()
    const jobId = await receiveJob()
    const stop = once(core, 'message')
    await fetch(`${base}/stop`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ chatId: 'chat' }) })
    expect(JSON.parse((await stop)[0].toString())).toMatchObject({ type: 'stop', jobId })
    core.send(JSON.stringify({ type: 'job', jobId, state: 'aborted' }))
    expect((await response).status).toBe(409)
    expect(await (await response).json()).toMatchObject({ jobId, state: 'aborted' })
    expect(drafts.has(draftKey)).toBe(true)
})

it.each([false, true])('only clears the submitted draft after the phone closes (edited: %s)', async edited => {
    const phone = new AbortController()
    const response = send(phone.signal)
    const jobId = await receiveJob()
    phone.abort()
    await expect(response).rejects.toMatchObject({ name: 'AbortError' })
    if (edited) drafts.set(draftKey, Buffer.from(JSON.stringify({ m: 'next', t: '' })))
    core.send(JSON.stringify({ type: 'input-saved', jobId }))
    core.send(JSON.stringify({ type: 'job', jobId, state: 'done' }))
    await vi.waitFor(async () => expect((await status()).jobs[0].state).toBe('done'))
    expect(drafts.has(draftKey)).toBe(edited)
    expect((await status()).jobs[0].savedSubmissionId).toBe(submissionId)
})

it('keeps the same job across a core reconnect and exposes a late write after completion', async () => {
    const response = send()
    const jobId = await receiveJob()
    core.send(JSON.stringify({ type: 'input-saved', jobId }))
    expect(await (await response).json()).toEqual({ jobId })
    core.close()
    await once(core, 'close')
    await vi.waitFor(() => expect(host.isCoreConnected()).toBe(false))
    expect((await connect([jobId])).jobs).toEqual([jobId])
    const update = { type: 'chat-updated', chaId: 'char', chatId: 'chat' }
    host.broadcastDbEvent(update, 'core')
    core.send(JSON.stringify({ type: 'job', jobId, state: 'done' }))
    await vi.waitFor(async () => expect((await status()).jobs).toMatchObject([{ jobId, state: 'done' }]))
    const first = (await status()).chatChanges[0].revision
    host.broadcastDbEvent(update, 'core')
    const latest = (await status()).chatChanges
    expect(latest).toHaveLength(1)
    expect(latest[0].revision).not.toBe(first)
})

it('asks the still-connected phone for a fresh plugin UI snapshot when the core returns', async () => {
    const ui = base.replace('/api/core', '/api/plugin-ui')
    const { ticket } = await (await fetch(`${ui}/ticket`, { method: 'POST' })).json()
    const phone = new WebSocket(`${ui.replace('http:', 'ws:')}/ws?ticket=${ticket}`)
    try {
        await once(phone, 'open')
        expect(phone.extensions).toContain('permessage-deflate')
        core.close()
        await once(core, 'close')
        const response = once(phone, 'message')
        await connect([])
        const [frame] = await response
        expect(JSON.parse(frame.toString())).toEqual({ type: 'pui', op: 'resync' })
    } finally {
        phone.terminate()
    }
})

it('a lost phone does not cancel the job; a new core without it reports failure', async () => {
    const phone = new AbortController()
    const response = send(phone.signal)
    const jobId = await receiveJob()
    phone.abort()
    await expect(response).rejects.toMatchObject({ name: 'AbortError' })
    expect((await status()).jobs).toMatchObject([{ jobId, state: 'queued' }])
    core.close()
    await once(core, 'close')
    await vi.waitFor(() => expect(host.isCoreConnected()).toBe(false))
    await connect([])
    expect((await status()).jobs).toMatchObject([{ jobId, state: 'error' }])
})

it('sanitizes request-status, replays only live statuses, clears on restart, and emits generated only on live SSE done', async () => {
    const sseAbort = new AbortController()
    const sseRes = await fetch(`${base}/events`, { signal: sseAbort.signal })
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    const events: Array<Record<string, any>> = []
    let buf = ''
    const pumping = (async () => {
        try {
            while (true) {
                const { value, done } = await reader.read()
                if (done) break
                buf += decoder.decode(value, { stream: true })
                const parts = buf.split('\n\n')
                buf = parts.pop() ?? ''
                for (const block of parts) {
                    const dataLines: string[] = []
                    for (const line of block.split('\n')) {
                        if (line.startsWith('data:')) dataLines.push(line.slice(5).trim())
                    }
                    if (dataLines.length > 0) events.push(JSON.parse(dataLines.join('\n')))
                }
            }
        } catch {}
    })()

    try {
        expect(sseRes.status).toBe(200)
        const response = send()
        const jobId = await receiveJob()
        core.send(JSON.stringify({ type: 'input-saved', jobId }))
        await response

        core.send(JSON.stringify({
            type: 'request-status',
            serverNow: 10000,
            entry: {
                id: 'rs-1', kind: 'main', label: 'Gemini', chatId: 'chat',
                phase: 'responding', thinkingTokens: 5, responseTokens: 25, tokPerSec: 20,
                startedAt: 9000, lastChunkAt: 9900, retryAttempt: 1,
                badges: [{ key: 'cache', text: 'hit 2k' }],
                thinkingText: 'must-strip', apiKey: 'sk-must-strip', headers: { auth: 'secret' },
            },
        }))
        await vi.waitFor(() => expect(events.some(e => e.type === 'request-status' && e.entry?.id === 'rs-1')).toBe(true))
        const liveEv = events.find(e => e.type === 'request-status' && e.entry?.id === 'rs-1')!
        expect(liveEv.entry).toMatchObject({ id: 'rs-1', label: 'Gemini', responseTokens: 25, retryAttempt: 1 })
        expect(JSON.stringify(liveEv)).not.toContain('must-strip')
        expect(JSON.stringify(liveEv)).not.toContain('secret')
        const firstStatus = (await status()).requestStatuses
        expect(firstStatus).toMatchObject([{ entry: { id: 'rs-1', phase: 'responding' } }])
        expect(firstStatus[0].serverNow).toBeGreaterThanOrEqual(10000)

        // Waiting without new core updates advances serverNow on subsequent /status polls and SSE replay
        // so clients do not see startedAt pulled forward on every poll.
        await new Promise(r => setTimeout(r, 40))
        const laterStatus = (await status()).requestStatuses
        expect(laterStatus[0].serverNow).toBeGreaterThan(firstStatus[0].serverNow)

        const replayAbort = new AbortController()
        const replayRes = await fetch(`${base}/events`, { signal: replayAbort.signal })
        const replayReader = replayRes.body!.getReader()
        let replayEv: Record<string, any> | null = null
        let replayBuf = ''
        try {
            while (!replayEv) {
                const { value, done } = await replayReader.read()
                if (done) break
                replayBuf += decoder.decode(value, { stream: true })
                const parts = replayBuf.split('\n\n')
                replayBuf = parts.pop() ?? ''
                for (const block of parts) {
                    const dataLines = block.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim())
                    if (dataLines.length > 0) {
                        const parsed = JSON.parse(dataLines.join('\n'))
                        if (parsed.type === 'request-status' && parsed.entry?.id === 'rs-1') {
                            replayEv = parsed
                            break
                        }
                    }
                }
            }
        } finally {
            replayAbort.abort()
        }
        expect(replayEv!.serverNow).toBeGreaterThanOrEqual(laterStatus[0].serverNow)

        // Terminal status broadcasts over SSE, but is evicted from active status cache/replay.
        core.send(JSON.stringify({
            type: 'request-status',
            serverNow: 10500,
            entry: { id: 'rs-1', kind: 'main', label: 'Gemini', chatId: 'chat', phase: 'done', responseTokens: 30, startedAt: 9000, lastChunkAt: 10400 },
        }))
        await vi.waitFor(() => expect(events.some(e => e.type === 'request-status' && e.entry?.phase === 'done')).toBe(true))
        expect((await status()).requestStatuses).toEqual([])

        // Live done broadcasts generated/elapsedMs/character, while /status history omits them.
        core.send(JSON.stringify({ type: 'job', jobId, state: 'done', generated: true, elapsedMs: 2400, character: 'Alice' }))
        await vi.waitFor(() => expect(events.some(e => e.type === 'job' && e.jobId === jobId && e.state === 'done')).toBe(true))
        const doneEv = events.find(e => e.type === 'job' && e.jobId === jobId && e.state === 'done')!
        expect(doneEv).toMatchObject({ state: 'done', generated: true, elapsedMs: 2400, character: 'Alice' })
        const statusJob = (await status()).jobs.find((j: any) => j.jobId === jobId)
        expect(statusJob.generated).toBeUndefined()

        // A live status left behind before a core restart is cleared on reconnect.
        core.send(JSON.stringify({
            type: 'request-status',
            serverNow: 11000,
            entry: { id: 'rs-stale', kind: 'main', label: 'Stale', phase: 'thinking', startedAt: 10900, lastChunkAt: 11000 },
        }))
        await vi.waitFor(async () => expect((await status()).requestStatuses).toHaveLength(1))
        core.close()
        await once(core, 'close')
        await connect([])
        expect((await status()).requestStatuses).toEqual([])
        await vi.waitFor(() => expect(events.some(e => e.type === 'request-status' && e.cleared === true)).toBe(true))
    } finally {
        sseAbort.abort()
        await pumping
    }
})

it('syncs emotion/imggen state with stale rejection, dedup, reconnect replay, and persistence across host restart', async () => {
    const events: Array<Record<string, any>> = []
    const sseAbort = new AbortController()
    const sseRes = await fetch(`${base}/events`, { signal: sseAbort.signal })
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    const pumping = (async () => {
        let buf = ''
        try {
            while (true) {
                const { value, done } = await reader.read()
                if (done) break
                buf += decoder.decode(value, { stream: true })
                const parts = buf.split('\n\n')
                buf = parts.pop() ?? ''
                for (const block of parts) {
                    const dataLines = block.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim())
                    if (dataLines.length > 0) events.push(JSON.parse(dataLines.join('\n')))
                }
            }
        } catch {}
    })()

    try {
        // Invalid asset ref (e.g. path traversal or inlay/) is dropped.
        core.send(JSON.stringify({
            type: 'emotion', chaId: 'char', chatId: 'chat', viewScreen: 'imggen', seq: 1, updatedAt: 1000,
            history: [['imggen', 'inlay/bad.png', 1000]],
        }))
        core.send(JSON.stringify({
            type: 'emotion', chaId: 'char', chatId: 'chat', viewScreen: 'imggen', seq: 2, updatedAt: 2000,
            history: [['imggen', 'cache/viewscreen-imggen/img1.png', 2000]],
        }))
        await vi.waitFor(() => expect(events.some(e => e.type === 'emotion')).toBe(true))
        const first = events.find(e => e.type === 'emotion')!
        expect(first).toMatchObject({
            chaId: 'char',
            chatId: 'chat',
            viewScreen: 'imggen',
            history: [['imggen', 'cache/viewscreen-imggen/img1.png', 2000]],
        })
        expect(first.seq).toBe(1)

        // Stale core seq <= 2 and identical history are ignored.
        core.send(JSON.stringify({
            type: 'emotion', chaId: 'char', chatId: 'chat', viewScreen: 'imggen', seq: 1, updatedAt: 1500,
            history: [['imggen', 'cache/viewscreen-imggen/old.png', 1500]],
        }))
        core.send(JSON.stringify({
            type: 'emotion', chaId: 'char', chatId: 'chat', viewScreen: 'imggen', seq: 3, updatedAt: 2000,
            history: [['imggen', 'cache/viewscreen-imggen/img1.png', 2000]],
        }))
        await new Promise(r => setTimeout(r, 30))
        expect(events.filter(e => e.type === 'emotion')).toHaveLength(1)
        expect((await status()).emotions).toMatchObject([{
            chaId: 'char',
            chatId: 'chat',
            viewScreen: 'imggen',
            seq: 1,
            history: [['imggen', 'cache/viewscreen-imggen/img1.png', 2000]],
        }])

        // Core reconnect resets local seq gate while host seq keeps increasing monotonically.
        core.close()
        await once(core, 'close')
        await connect([])
        core.send(JSON.stringify({
            type: 'emotion', chaId: 'char', chatId: 'chat', viewScreen: 'imggen', seq: 1, updatedAt: 3000,
            history: [['imggen', 'cache/viewscreen-imggen/img2.png', 3000]],
        }))
        await vi.waitFor(() => expect(events.filter(e => e.type === 'emotion')).toHaveLength(2))
        expect(events.filter(e => e.type === 'emotion')[1].seq).toBe(2)

        // Fresh host instance reloads persisted emotions from disk for reconnecting clients.
        const reloaded = pkg.createCoreHost({ savePath, checkAuth: async () => true, logger: {} })
        const app2 = express()
        reloaded.attachRoutes(app2)
        const server2 = createServer(app2)
        server2.listen(0, '127.0.0.1')
        await once(server2, 'listening')
        try {
            const addr2 = server2.address() as { port: number }
            const st2 = await (await fetch(`http://127.0.0.1:${addr2.port}/api/core/status`)).json()
            expect(st2.emotions).toMatchObject([{
                chaId: 'char',
                chatId: 'chat',
                seq: 2,
                history: [['imggen', 'cache/viewscreen-imggen/img2.png', 3000]],
            }])
        } finally {
            server2.closeAllConnections()
            await new Promise<void>(resolve => server2.close(() => resolve()))
        }
    } finally {
        sseAbort.abort()
        await pumping
    }
})

it('relays live-only device and external audio TTS without replaying on reconnect or storing when no device is connected', async () => {
    // Non-core caller is rejected on /api/core/tts-audio.
    const unauthUpload = await fetch(`${base}/tts-audio`, {
        method: 'POST',
        headers: { 'x-tts-cha-id': 'char', 'x-tts-chat-id': 'chat' },
        body: Buffer.from([1, 2, 3]),
    })
    expect(unauthUpload.status).toBe(403)

    // With zero SSE clients, upload is skipped immediately and nothing is retained.
    const skippedUpload = await fetch(`${base}/tts-audio`, {
        method: 'POST',
        headers: {
            'x-core-key': host.getCoreKey(),
            'x-tts-cha-id': 'char',
            'x-tts-chat-id': 'chat',
            'x-tts-mime': 'audio/mpeg',
        },
        body: Buffer.from([9, 8, 7]),
    })
    expect(skippedUpload.status).toBe(200)
    expect(await skippedUpload.json()).toMatchObject({ ok: true, skipped: true })

    // Connect a live SSE client.
    const events: Array<Record<string, any>> = []
    const sseAbort = new AbortController()
    const sseRes = await fetch(`${base}/events`, { signal: sseAbort.signal })
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    const pumping = (async () => {
        let buf = ''
        try {
            while (true) {
                const { value, done } = await reader.read()
                if (done) break
                buf += decoder.decode(value, { stream: true })
                const parts = buf.split('\n\n')
                buf = parts.pop() ?? ''
                for (const block of parts) {
                    const dataLines = block.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim())
                    if (dataLines.length > 0) events.push(JSON.parse(dataLines.join('\n')))
                }
            }
        } catch {}
    })()

    try {
        // Wait for SSE client registration before uploading.
        await vi.waitFor(async () => {
            const probe = await fetch(`${base}/tts-audio`, {
                method: 'POST',
                headers: {
                    'x-core-key': host.getCoreKey(),
                    'x-tts-cha-id': 'char',
                    'x-tts-chat-id': 'chat',
                    'x-tts-mime': 'audio/wav',
                    'content-type': 'application/octet-stream',
                },
                body: Buffer.from([0x52, 0x49, 0x46, 0x46]),
            })
            const json = await probe.json()
            expect(json.clipId).toBeTruthy()
            core.send(JSON.stringify({
                type: 'tts',
                id: 'tts-audio-1',
                kind: 'audio',
                chaId: 'char',
                chatId: 'chat',
                ttsMode: 'openai',
                clipId: json.clipId,
                volume: 0.9,
            }))
        })

        core.send(JSON.stringify({
            type: 'tts',
            id: 'tts-dev-1',
            kind: 'device',
            chaId: 'char',
            chatId: 'chat',
            ttsMode: 'webspeech',
            text: 'Live speech',
            voice: 'VoiceA',
        }))

        await vi.waitFor(() => expect(events.filter(e => e.type === 'tts')).toHaveLength(2))
        const audioEv = events.find(e => e.type === 'tts' && e.kind === 'audio')!
        const devEv = events.find(e => e.type === 'tts' && e.kind === 'device')!
        expect(devEv).toMatchObject({ id: 'tts-dev-1', ttsMode: 'webspeech', text: 'Live speech', voice: 'VoiceA' })
        expect(audioEv).toMatchObject({ id: 'tts-audio-1', ttsMode: 'openai', mimeType: 'audio/wav', volume: 0.9 })

        // Device fetches the uploaded clip bytes.
        const clipRes = await fetch(`${base.replace('/api/core', '')}${audioEv.audioUrl}`)
        expect(clipRes.status).toBe(200)
        expect(clipRes.headers.get('content-type')).toContain('audio/wav')
        expect(Array.from(new Uint8Array(await clipRes.arrayBuffer()))).toEqual([0x52, 0x49, 0x46, 0x46])

        // Reconnect /status and a fresh SSE connection must NEVER replay TTS events.
        const st = await status()
        expect(st.tts).toBeUndefined()
        const reconnectEvents: Array<Record<string, any>> = []
        const reconnectAbort = new AbortController()
        const reconnectRes = await fetch(`${base}/events`, { signal: reconnectAbort.signal })
        const r2 = reconnectRes.body!.getReader()
        setTimeout(() => reconnectAbort.abort(), 60)
        try {
            while (true) {
                const { value, done } = await r2.read()
                if (done) break
                const txt = decoder.decode(value, { stream: true })
                for (const line of txt.split('\n')) {
                    if (line.startsWith('data:')) reconnectEvents.push(JSON.parse(line.slice(5).trim()))
                }
            }
        } catch {}
        expect(reconnectEvents.some(e => e.type === 'tts')).toBe(false)

        // P3 job completion metadata flows to live SSE and failedTranslationMessageIds persists in /status.
        const response = send()
        const jobId = await receiveJob()
        core.send(JSON.stringify({ type: 'input-saved', jobId }))
        await response
        core.send(JSON.stringify({
            type: 'job',
            jobId,
            state: 'done',
            generated: true,
            elapsedMs: 1500,
            character: 'Alice',
            translated: true,
            failedTranslationMessageIds: ['m-fail-1'],
            translationError: 'Rate limited',
            emotionError: 'Emotion failed',
            ttsError: 'TTS failed',
        }))
        await vi.waitFor(() => expect(events.some(e => e.type === 'job' && e.jobId === jobId && e.state === 'done')).toBe(true))
        const doneEv = events.find(e => e.type === 'job' && e.jobId === jobId && e.state === 'done')!
        expect(doneEv).toMatchObject({
            generated: true,
            translated: true,
            failedTranslationMessageIds: ['m-fail-1'],
            translationError: 'Rate limited',
            emotionError: 'Emotion failed',
            ttsError: 'TTS failed',
        })
        const statusJob = (await status()).jobs.find((j: any) => j.jobId === jobId)
        expect(statusJob.failedTranslationMessageIds).toEqual(['m-fail-1'])
    } finally {
        sseAbort.abort()
        await pumping
    }
})

it('P4: supports mode=suggest with suggestError, batch dispatch/lock, SSE privacy, durable .po artifacts across restarts without auto-retry', async () => {
    // 1) mode='suggest' accepted and relays suggestError without mutating drafts
    const suggestJobPromise = receiveJob()
    const suggestRes = await fetch(`${base}/send`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chaId: 'char', chatId: 'chat', mode: 'suggest' }),
    })
    expect(suggestRes.status).toBe(200)
    const suggestPayload = await suggestRes.json()
    const suggestJobId = await suggestJobPromise
    expect(suggestJobId).toBe(suggestPayload.jobId)
    core.send(JSON.stringify({ type: 'job', jobId: suggestJobId, state: 'done', suggestError: 'Auto-suggest failed' }))
    await vi.waitFor(async () => {
        const j = (await status()).jobs.find((x: any) => x.jobId === suggestJobId)
        expect(j?.state).toBe('done')
    })

    // 2) Start an SSE listener to verify zero raw batch content leaks to SSE
    const events: Array<Record<string, any>> = []
    const sseAbort = new AbortController()
    const sseRes = await fetch(`${base}/events`, { signal: sseAbort.signal })
    const reader = sseRes.body!.getReader()
    const decoder = new TextDecoder()
    const pumping = (async () => {
        let buf = ''
        try {
            while (true) {
                const { value, done } = await reader.read()
                if (done) break
                buf += decoder.decode(value, { stream: true })
                const parts = buf.split('\n\n')
                buf = parts.pop()!
                for (const part of parts) {
                    const line = part.split('\n').find(l => l.startsWith('data:'))
                    if (line) events.push(JSON.parse(line.slice(5).trim()))
                }
            }
        } catch {}
    })()

    try {
        // 3) POST /api/core/batch for a .po job; duplicate on same chat returns 409
        const dispatchedPromise = receiveCoreMessage((m) => m.type === 'batch')
        const batchRes = await fetch(`${base}/batch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chaId: 'char',
                chatId: 'chat',
                kind: 'po',
                fileName: 'dialogue.po',
                content: 'msgid "TOP_SECRET_SOURCE_TEXT"\nmsgstr ""\n',
            }),
        })
        expect(batchRes.status).toBe(200)
        const batchData = await batchRes.json()
        const batchJobId = batchData.jobId as string
        const dispatched = await dispatchedPromise
        expect(dispatched).toMatchObject({
            type: 'batch',
            jobId: batchJobId,
            kind: 'po',
            chaId: 'char',
            chatId: 'chat',
            fileName: 'dialogue.po',
        })
        expect(dispatched.content).toContain('TOP_SECRET_SOURCE_TEXT')

        const dupRes = await fetch(`${base}/batch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ chaId: 'char', chatId: 'chat', kind: 'multisend', items: ['hi'] }),
        })
        expect(dupRes.status).toBe(409)

        // 4) Close SSE so 0 clients are connected, then upload .po artifact from core
        sseAbort.abort()
        await pumping
        await new Promise(r => setTimeout(r, 30))

        const poBytes = new TextEncoder().encode('msgid "TOP_SECRET_SOURCE_TEXT"\nmsgstr "번역 결과"\n')
        const uploadRes = await fetch(`${base}/batch-artifact`, {
            method: 'POST',
            headers: {
                'x-core-key': host.getCoreKey(),
                'x-batch-job-id': batchJobId,
                'x-batch-file-name': encodeURIComponent('translated-dialogue.po'),
                'x-batch-translated-count': '1',
                'x-batch-total-count': '1',
                'x-batch-partial': '0',
                'content-type': 'text/x-gettext-translation; charset=utf-8',
            },
            body: poBytes,
        })
        expect(uploadRes.status).toBe(200)
        const { artifact } = await uploadRes.json()
        expect(artifact.artifactId).toBeTruthy()

        core.send(JSON.stringify({
            type: 'batch-progress',
            jobId: batchJobId,
            progress: {
                total: 1,
                completed: 1,
                succeeded: 1,
                failed: 0,
            },
            failures: [],
        }))
        core.send(JSON.stringify({ type: 'job', jobId: batchJobId, state: 'done' }))
        await vi.waitFor(async () => {
            const st = await status()
            expect(st.batches.find((b: any) => b.jobId === batchJobId)?.state).toBe('done')
        })

        // Verify neither SSE nor /api/core/status leaked raw .po source/translated text
        expect(JSON.stringify(events)).not.toContain('TOP_SECRET_SOURCE_TEXT')
        const st = await status()
        expect(JSON.stringify(st)).not.toContain('TOP_SECRET_SOURCE_TEXT')
        expect(JSON.stringify(st)).not.toContain('번역 결과')

        // 5) Another device (fresh request) downloads the .po artifact
        const dlRes = await fetch(`${base}/batch-artifacts/${artifact.artifactId}`)
        expect(dlRes.status).toBe(200)
        expect(dlRes.headers.get('content-disposition')).toContain('translated-dialogue.po')
        expect(await dlRes.text()).toBe('msgid "TOP_SECRET_SOURCE_TEXT"\nmsgstr "번역 결과"\n')

        // 6) Simulate a second in-flight batch interrupted by server restart:
        //    must be marked 'error' on restart and NEVER auto-re-dispatched to core.
        const interruptedMsgPromise = receiveCoreMessage((m) => m.type === 'batch')
        const interruptedRes = await fetch(`${base}/batch`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({
                chaId: 'char',
                chatId: 'chat',
                kind: 'multisend',
                items: ['SECRET_MULTISEND_ITEM'],
            }),
        })
        expect(interruptedRes.status).toBe(200)
        const interruptedJobId = (await interruptedRes.json()).jobId as string
        await interruptedMsgPromise

        // Spin up a fresh coreHost against the same savePath (simulating restart)
        const host2 = pkg.createCoreHost({
            savePath,
            checkAuth: async () => true,
            logger: {},
            draftStore: { get: drafts.get.bind(drafts), remove: drafts.delete.bind(drafts) },
        })
        const app2 = express()
        host2.attachRoutes(app2)
        const server2 = createServer(app2)
        host2.attachWebSocket(server2)
        server2.listen(0, '127.0.0.1')
        await once(server2, 'listening')
        const addr2 = server2.address()
        if (!addr2 || typeof addr2 === 'string') throw new Error('Missing restart listener')
        const base2 = `http://127.0.0.1:${addr2.port}/api/core`

        try {
            // Connect a fresh core WS — it must NOT receive any re-dispatched batch job!
            const core2 = new WebSocket(base2.replace('http:', 'ws:') + '/ws')
            await once(core2, 'open')
            const unexpectedJobs: any[] = []
            core2.on('message', (raw) => {
                const msg = JSON.parse(raw.toString())
                if (msg.type === 'batch' || msg.type === 'send') unexpectedJobs.push(msg)
            })
            core2.send(JSON.stringify({ type: 'hello', key: host2.getCoreKey(), jobs: [] }))
            await new Promise(r => setTimeout(r, 80))
            expect(unexpectedJobs).toHaveLength(0)

            const st2 = await (await fetch(`${base2}/status`)).json()
            const completedAfterRestart = st2.batches.find((b: any) => b.jobId === batchJobId)
            const interruptedAfterRestart = st2.batches.find((b: any) => b.jobId === interruptedJobId)
            expect(completedAfterRestart?.state).toBe('done')
            expect(interruptedAfterRestart?.state).toBe('error')
            expect(interruptedAfterRestart?.error).toContain('restarted')
            expect(JSON.stringify(st2)).not.toContain('SECRET_MULTISEND_ITEM')

            // Artifact from before restart is still downloadable!
            const dlAfterRestart = await fetch(`${base2}/batch-artifacts/${artifact.artifactId}`)
            expect(dlAfterRestart.status).toBe(200)
            expect(await dlAfterRestart.text()).toContain('msgstr "번역 결과"')

            // Dismissing removes batch record and deletes its artifact file
            const delRes = await fetch(`${base2}/batches/${batchJobId}`, { method: 'DELETE' })
            expect(delRes.status).toBe(200)
            const dlDeleted = await fetch(`${base2}/batch-artifacts/${artifact.artifactId}`)
            expect(dlDeleted.status).toBe(404)

            core2.terminate()
        } finally {
            server2.closeAllConnections()
            await new Promise<void>(resolve => server2.close(() => resolve()))
        }
    } finally {
        sseAbort.abort()
    }
})

it('loadPersistedBatches preserves existing .po artifacts when batches.json is corrupted or non-array', async () => {
    const artifactsDir = join(savePath, '__core_batch_artifacts')
    mkdirSync(artifactsDir, { recursive: true })

    const validArtifactPath = join(artifactsDir, 'keep-me.po')
    const tmpArtifactPath = join(artifactsDir, 'crash-leftover.po.tmp')
    writeFileSync(validArtifactPath, 'msgid "Keep"\nmsgstr "보존"\n', 'utf-8')
    writeFileSync(tmpArtifactPath, 'partial', 'utf-8')
    writeFileSync(join(savePath, '__core_batches.json'), '{not valid json', 'utf-8')

    // Case 1: invalid JSON -> valid .po artifact MUST survive; .tmp crash file is cleaned
    pkg.createCoreHost({
        savePath,
        checkAuth: async () => true,
        logger: {},
    })
    expect(existsSync(validArtifactPath)).toBe(true)
    expect(readFileSync(validArtifactPath, 'utf-8')).toContain('보존')
    expect(existsSync(tmpArtifactPath)).toBe(false)

    // Case 2: non-array JSON -> valid .po artifact MUST still survive
    writeFileSync(join(savePath, '__core_batches.json'), '{"unexpected": true}', 'utf-8')
    pkg.createCoreHost({
        savePath,
        checkAuth: async () => true,
        logger: {},
    })
    expect(existsSync(validArtifactPath)).toBe(true)
})

it('core-host propagates SSE client presence in hello_ack and live sse-clients connect/disconnect events', async () => {
    // Disconnect the default core WS from beforeEach so we observe fresh hello_ack frames
    core.terminate()
    await new Promise(r => setTimeout(r, 30))

    // 1) Initial core connect with 0 SSE clients -> hello_ack has sseClients: 0
    const ack0 = await connect([])
    expect(ack0.type).toBe('hello_ack')
    expect(ack0.sseClients).toBe(0)
    const messagesA: any[] = []
    core.on('message', (raw) => messagesA.push(JSON.parse(raw.toString())))

    // 2) Device opens SSE stream -> core receives { type: 'sse-clients', count: 1 }
    const sseAbort = new AbortController()
    const sseRes = await fetch(`${base}/events`, { signal: sseAbort.signal })
    expect(sseRes.status).toBe(200)
    await vi.waitFor(() => expect(messagesA.some(m => m.type === 'sse-clients' && m.count === 1)).toBe(true))

    // 3) Core reconnects while SSE is already connected -> hello_ack carries initial sseClients: 1
    core.terminate()
    await new Promise(r => setTimeout(r, 30))
    const ack1 = await connect([])
    expect(ack1.type).toBe('hello_ack')
    expect(ack1.sseClients).toBe(1)
    const messagesB: any[] = []
    core.on('message', (raw) => messagesB.push(JSON.parse(raw.toString())))

    // 4) Device closes SSE stream -> core receives { type: 'sse-clients', count: 0 }
    sseAbort.abort()
    await vi.waitFor(() => expect(messagesB.some(m => m.type === 'sse-clients' && m.count === 0)).toBe(true))
})

it('keeps the timezone of the client that connected or sent last', async () => {
    const onTimezoneChange = vi.fn()
    const restart = () => pkg.createCoreHost({ savePath, checkAuth: async () => true, logger: {}, onTimezoneChange })
    const tzHost = restart()
    const app = express()
    tzHost.attachRoutes(app)
    const tzServer = createServer(app)
    tzServer.listen(0, '127.0.0.1')
    await once(tzServer, 'listening')
    const url = `http://127.0.0.1:${(tzServer.address() as any).port}/api/core`
    const events = async (headers: Record<string, string>) => {
        const abort = new AbortController()
        await fetch(`${url}/events`, { headers, signal: abort.signal })
        abort.abort()
    }
    try {
        expect(tzHost.getTimezone()).toBeNull()
        await events({ 'x-risu-timezone': 'Asia/Seoul' })
        await events({ 'x-risu-timezone': 'Asia/Seoul' })
        expect(tzHost.getTimezone()).toBe('Asia/Seoul')
        expect(onTimezoneChange).toHaveBeenCalledTimes(1)

        await events({ 'x-risu-timezone': 'Not/AZone' })
        await events({ 'x-risu-timezone': 'America/New_York', 'x-core-key': tzHost.getCoreKey() })
        await events({})
        expect(tzHost.getTimezone()).toBe('Asia/Seoul')

        await fetch(`${url}/send`, { method: 'POST', headers: { 'x-risu-timezone': 'Asia/Tokyo' } })
        expect(tzHost.getTimezone()).toBe('Asia/Tokyo')
        expect(onTimezoneChange).toHaveBeenCalledTimes(2)
        expect(restart().getTimezone()).toBe('Asia/Tokyo')
    } finally {
        tzServer.closeAllConnections()
        await new Promise<void>(resolve => tzServer.close(() => resolve()))
    }
})

it('reloads the core page once after a long time without use, and only while nothing works', async () => {
    const refreshCoreToken = vi.fn(async () => true)
    const idleHost = pkg.createCoreHost({
        savePath, checkAuth: async () => true, logger: {}, refreshCoreToken,
        idleReloadAfterMs: 150, idleCheckIntervalMs: 20,
    })
    const app = express()
    idleHost.attachRoutes(app)
    const idleServer = createServer(app)
    idleHost.attachWebSocket(idleServer)
    idleServer.listen(0, '127.0.0.1')
    await once(idleServer, 'listening')
    const url = `127.0.0.1:${(idleServer.address() as { port: number }).port}`
    const idleCore = new WebSocket(`ws://${url}/api/core/ws`)
    const received: string[] = []
    let idle = false
    idleCore.on('message', (raw) => {
        const { type } = JSON.parse(raw.toString())
        received.push(type)
        if (type === 'idle-check' && idle) idleCore.send(JSON.stringify({ type: 'idle' }))
    })
    const count = (type: string) => received.filter(t => t === type).length
    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
    const post = (path: string, body = {}) => fetch(`http://${url}/api/core/${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })
    try {
        await once(idleCore, 'open')
        idleCore.send(JSON.stringify({ type: 'hello', key: idleHost.getCoreKey(), jobs: [] }))
        await vi.waitFor(() => expect(count('hello_ack')).toBe(1))

        // Never used since the start: nothing to reload for.
        await wait(250)
        expect(count('idle-check')).toBe(0)

        await post('activity')
        await wait(80)
        expect(count('idle-check')).toBe(0)

        // Due, but a plugin still works in the core.
        await vi.waitFor(() => expect(count('idle-check')).toBeGreaterThan(1))
        expect(count('reload-page')).toBe(0)
        expect(refreshCoreToken).not.toHaveBeenCalled()

        idle = true
        await vi.waitFor(() => expect(count('reload-page')).toBe(1))
        expect(refreshCoreToken).toHaveBeenCalledTimes(1)
        const checks = count('idle-check')
        await wait(250)
        expect(count('idle-check')).toBe(checks)
        expect(count('reload-page')).toBe(1)

        // A running reply holds it back, and the time counts from its end.
        const { jobId } = await (await post('send', { chaId: 'char', chatId: 'chat', text: 'hi' })).json()
        await wait(250)
        expect(count('idle-check')).toBe(checks)
        idleCore.send(JSON.stringify({ type: 'job', jobId, state: 'done' }))
        await wait(80)
        expect(count('reload-page')).toBe(1)
        await vi.waitFor(() => expect(count('reload-page')).toBe(2))
    } finally {
        idleCore.terminate()
        idleServer.closeAllConnections()
        await new Promise<void>(resolve => idleServer.close(() => resolve()))
    }
})

it('stops the core once everything has ended for a while, and the next page starts it and waits', async () => {
    let coreWs: WebSocket | null = null
    let sinceWorkMs: number | undefined
    let url = ''
    let checks = 0
    const connectCore = async () => {
        const ws = new WebSocket(`ws://${url}/api/core/ws`)
        coreWs = ws
        ws.on('message', (raw) => {
            const msg = JSON.parse(raw.toString())
            if (msg.type === 'idle-check') {
                checks++
                ws.send(JSON.stringify({ type: 'idle', sinceWorkMs }))
            }
            if (msg.type === 'send') setTimeout(() => ws.send(JSON.stringify({ type: 'job', jobId: msg.jobId, state: 'done' })), 20)
        })
        await once(ws, 'open')
        ws.send(JSON.stringify({ type: 'hello', key: host.getCoreKey(), jobs: [] }))
        await once(ws, 'message')
    }
    const stopCore = vi.fn(() => { coreWs?.close(); return true })
    const startCore = vi.fn(() => { setTimeout(connectCore, 100) })
    const host = pkg.createCoreHost({
        savePath, checkAuth: async () => true, logger: {}, stopCore, startCore,
        sleepAfterMs: 200, idleCheckIntervalMs: 20, wakeTimeoutMs: 1000,
    })
    const app = express()
    host.attachRoutes(app)
    const server = createServer(app)
    host.attachWebSocket(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    url = `127.0.0.1:${(server.address() as { port: number }).port}`
    const wait = (ms: number) => new Promise(resolve => setTimeout(resolve, ms))
    const post = async (path: string, body = {}) => (await fetch(`http://${url}${path}`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
    })).json()
    const status = async () => (await fetch(`http://${url}/api/core/status`)).json()
    try {
        await connectCore()

        // An open page keeps it running, used or not; the time counts from its end.
        const page = new AbortController()
        await fetch(`http://${url}/api/core/events`, { signal: page.signal })
        await wait(300)
        expect(checks).toBe(0)
        page.abort()
        await wait(120)
        expect(stopCore).not.toHaveBeenCalled()

        // So does what a plugin did after that.
        sinceWorkMs = 0
        await vi.waitFor(() => expect(checks).toBeGreaterThan(0))
        expect(stopCore).not.toHaveBeenCalled()
        sinceWorkMs = undefined
        await vi.waitFor(() => expect(stopCore).toHaveBeenCalledTimes(1))
        await wait(50)
        expect(startCore).not.toHaveBeenCalled()

        // Asleep is not an error: the page may go on, and what it sends waits.
        expect(await status()).toMatchObject({ connected: true, waking: true })
        const [sent, woken, ticket] = await Promise.all([
            post('/api/core/send', { chaId: 'char', chatId: 'chat', text: 'hi' }),
            post('/api/core/wake'),
            post('/api/plugin-ui/ticket'),
        ])
        expect(sent.jobId).toEqual(expect.any(String))
        expect(woken).toEqual({ ok: true })
        expect(ticket.ticket).toEqual(expect.any(String))
        expect(startCore).toHaveBeenCalledTimes(1)
        expect(await status()).toMatchObject({ connected: true, waking: false })

        // A core that does not come back is reported as before.
        await vi.waitFor(() => expect(stopCore).toHaveBeenCalledTimes(2), 2000)
        await wait(50)
        startCore.mockImplementation(() => {})
        expect(await post('/api/core/wake')).toEqual({ ok: false })
        expect(await status()).toMatchObject({ connected: false, waking: false })
    } finally {
        coreWs?.terminate()
        server.closeAllConnections()
        await new Promise<void>(resolve => server.close(() => resolve()))
    }
})

it('events are gzipped for a client that takes it, each arriving at once', async () => {
    for (const encoding of ['gzip', 'identity']) {
        const response = await new Promise<IncomingMessage>((resolve, reject) => {
            httpGet(`${base}/events`, { headers: { 'accept-encoding': encoding } }, resolve).on('error', reject)
        })
        try {
            expect(response.headers['content-encoding']).toBe(encoding === 'gzip' ? 'gzip' : undefined)
            let wire = 0
            let text = ''
            const body = encoding === 'gzip' ? response.pipe(createGunzip()) : response
            response.on('data', (chunk) => { wire += chunk.length })
            body.on('data', (chunk) => { text += String(chunk) })
            await vi.waitFor(() => expect(text).toContain(': connected'))
            const patch = [{ op: 'replace', path: '/a', value: 'word '.repeat(5000) }]
            host.broadcastDbEvent({ type: 'db-patch', etag: 'e', patch }, 'elsewhere')
            await vi.waitFor(() => expect(text).toContain('"etag":"e"'))
            await vi.waitFor(() => expect(text.endsWith('\n\n')).toBe(true))
            expect(JSON.parse(text.split('data: ').at(-1)!).patch).toEqual(patch)
            expect(wire < 2000).toBe(encoding === 'gzip')
        } finally {
            response.destroy()
        }
    }
})

test('after the data was replaced, an older core page reloads without saving and its writes are refused', async () => {
    const refreshCoreToken = vi.fn(async () => true)
    const guardHost = pkg.createCoreHost({ savePath, checkAuth: async () => true, logger: {}, refreshCoreToken })
    const app = express()
    guardHost.attachRoutes(app)
    const guardServer = createServer(app)
    guardHost.attachWebSocket(guardServer)
    guardServer.listen(0, '127.0.0.1')
    await once(guardServer, 'listening')
    const { port: guardPort } = guardServer.address() as { port: number }
    const guardCore = new WebSocket(`ws://127.0.0.1:${guardPort}/api/core/ws`)
    const received: any[] = []
    guardCore.on('message', raw => received.push(JSON.parse(raw.toString())))
    const page = (id: string, key = guardHost.getCoreKey()) => ({ headers: { 'x-core-key': key, 'x-core-page': id } })
    try {
        await once(guardCore, 'open')
        guardCore.send(JSON.stringify({ type: 'hello', key: guardHost.getCoreKey(), page: 'old', jobs: [] }))
        await vi.waitFor(() => expect(received.some(m => m.type === 'hello_ack')).toBe(true))
        guardHost.noteCorePage(page('old'))
        expect(guardHost.isStaleCorePage(page('old'))).toBe(false)

        guardHost.reloadStaleCore()
        expect(guardHost.isStaleCorePage(page('old'))).toBe(true)
        await vi.waitFor(() => expect(received.filter(m => m.type === 'reload-page')).toEqual([{ type: 'reload-page', discard: true }]))
        expect(refreshCoreToken).toHaveBeenCalledTimes(1)

        // The page that loaded afterwards has the new data.
        guardHost.noteCorePage(page('new'))
        expect(guardHost.isStaleCorePage(page('new'))).toBe(false)
        expect(guardHost.isStaleCorePage(page('old', 'wrong key'))).toBe(false)
    } finally {
        guardCore.close()
        guardServer.close()
    }
})
