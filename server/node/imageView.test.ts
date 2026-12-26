import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import zlib from 'node:zlib'
import { fileURLToPath } from 'node:url'
import pkg from './image-view.cjs'

// Pages show a WebP of a generated PNG; a download, a plugin and the server
// core get the stored file from the same address.

const HERE = path.dirname(fileURLToPath(import.meta.url))
const SERVER_PATH = path.join(HERE, 'server.cjs')

let tmpDir: string
let base: string
let child: ChildProcessWithoutNullStreams
let token: string
let stdout = ''
let stderr = ''

function jwt(secret: string) {
    const now = Math.floor(Date.now() / 1000)
    const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url')
    const payload = Buffer.from(JSON.stringify({ iat: now, exp: now + 300 })).toString('base64url')
    const sig = crypto.createHmac('sha256', secret)
        .update(`${header}.${payload}`)
        .digest('base64url')
    return `${header}.${payload}.${sig}`
}

function reservePort(): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = net.createServer()
        server.once('error', reject)
        server.listen(0, '127.0.0.1', () => {
            const nextPort = (server.address() as net.AddressInfo).port
            server.close(() => resolve(nextPort))
        })
    })
}

async function waitForServer() {
    const deadline = Date.now() + 10_000
    while (Date.now() < deadline) {
        if (child.exitCode !== null) {
            throw new Error(`server exited early\nstdout:\n${stdout}\nstderr:\n${stderr}`)
        }
        try {
            const res = await fetch(`${base}/api/test_auth`)
            if (res.ok) return
        } catch {
            // not listening yet
        }
        await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`server did not start\nstdout:\n${stdout}\nstderr:\n${stderr}`)
}

async function stopServer() {
    if (!child || child.exitCode !== null) return
    const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
    child.kill('SIGTERM')
    await Promise.race([
        exited,
        new Promise<void>((resolve) => setTimeout(resolve, 3000)),
    ])
    if (child.exitCode === null) child.kill('SIGKILL')
}

function chunk(type: string, data: Buffer) {
    const out = Buffer.alloc(12 + data.length)
    out.writeUInt32BE(data.length, 0)
    out.write(type, 4, 'latin1')
    data.copy(out, 8)
    out.writeUInt32BE(zlib.crc32(out.subarray(4, 8 + data.length)), 8 + data.length)
    return out
}

/** A picture-like PNG: smooth colours with a little noise. */
function makePng(size: number, ...extra: Buffer[]) {
    const raw = Buffer.alloc((size * 3 + 1) * size)
    let seed = 1
    for (let y = 0; y < size; y++) {
        for (let x = 0; x < size; x++) {
            seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
            const at = y * (size * 3 + 1) + 1 + x * 3
            raw[at] = (x * 255 / size) + (seed & 7)
            raw[at + 1] = (y * 255 / size) + ((seed >> 8) & 7)
            raw[at + 2] = 100 + ((seed >> 16) & 7)
        }
    }
    const head = Buffer.alloc(13)
    head.writeUInt32BE(size, 0)
    head.writeUInt32BE(size, 4)
    head.set([8, 2, 0, 0, 0], 8)
    return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', head), ...extra,
        chunk('IDAT', zlib.deflateSync(raw, { level: 1 })), chunk('IEND', Buffer.alloc(0))])
}

const png = makePng(400)

beforeAll(async () => {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'image-view-test-'))
    const port = await reservePort()
    base = `http://127.0.0.1:${port}`
    stdout = ''
    stderr = ''
    child = spawn(process.execPath, [SERVER_PATH], {
        cwd: tmpDir,
        env: {
            ...process.env,
            PORT: String(port),
            RISU_TUNNEL_DISABLED: 'true',
            RISU_UPDATE_CHECK: 'false',
            POCKETRISU_BACKUP_INTERVAL_MS: String(60 * 60 * 1000),
        },
    })
    child.stdout.on('data', (chunk) => { stdout += String(chunk) })
    child.stderr.on('data', (chunk) => { stderr += String(chunk) })
    await waitForServer()
    const secret = fs.readFileSync(path.join(tmpDir, 'save', '__jwt_secret'), 'utf-8').trim()
    token = jwt(secret)
})

afterAll(async () => {
    await stopServer()
    fs.rmSync(tmpDir, { recursive: true, force: true })
})

type Answer = { status: number, headers: http.IncomingHttpHeaders, body: Buffer }
const get = (url: string, headers: Record<string, string>) => new Promise<Answer>((resolve, reject) => {
    http.get(url, { headers }, (res) => {
        const parts: Buffer[] = []
        res.on('data', (part) => parts.push(part))
        res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body: Buffer.concat(parts) }))
    }).on('error', reject)
})
async function signIn(extra: Record<string, string> = {}) {
    const res = await fetch(`${base}/api/session`, { method: 'POST', headers: { 'risu-auth': token, ...extra } })
    return (res.headers.get('set-cookie') ?? '').split(';')[0]
}
const hex = (key: string) => Buffer.from(key, 'utf-8').toString('hex')
async function store(key: string, data: Buffer) {
    const res = await fetch(`${base}/api/write`, {
        method: 'POST',
        headers: { 'risu-auth': token, 'x-session-id': 'test', 'file-path': hex(key), 'content-type': 'application/octet-stream' },
        body: new Uint8Array(data),
    })
    expect(res.status).toBe(200)
    return `${base}/api/asset/${hex(key)}`
}

describe('viewing copies', () => {
    it('shows a WebP, and gives the stored PNG to everything else', async () => {
        await signIn({ 'x-session-id': 'test' })
        const cookie = await signIn()
        const url = await store('assets/picture.png', png)

        const shown = await get(url, { cookie, 'sec-fetch-dest': 'image' })
        expect(shown.status).toBe(200)
        expect(shown.headers['content-type']).toBe('image/webp')
        expect(shown.headers.vary).toContain('Sec-Fetch-Dest')
        expect(shown.body.toString('latin1', 8, 12)).toBe('WEBP')
        expect(shown.body.length).toBeLessThan(png.length / 3)

        // A download or fetch(), also when it holds the page's copy; and a browser that does not say.
        const etag = shown.headers.etag!
        for (const headers of [{ 'sec-fetch-dest': 'empty', 'if-none-match': etag }, { 'sec-fetch-dest': 'document' }, {}] as Record<string, string>[]) {
            const file = await get(url, { cookie, ...headers })
            expect(file.status).toBe(200)
            expect(file.headers['content-type']).toBe('image/png')
            expect(file.headers.vary).toContain('Sec-Fetch-Dest')
            expect(file.body.equals(png)).toBe(true)
        }
        expect((await get(url, { cookie, 'sec-fetch-dest': 'image', 'if-none-match': etag })).status).toBe(304)

        // Plugins in the core may draw the image to edit it.
        const core = await signIn({ 'x-core-key': 'key' })
        expect((await get(url, { cookie: core, 'sec-fetch-dest': 'image' })).body.equals(png)).toBe(true)
    })

    it('leaves small and other files alone', async () => {
        await signIn({ 'x-session-id': 'test' })
        const cookie = await signIn()
        const small = makePng(40)
        const url = await store('assets/icon.png', small)
        const shown = await get(url, { cookie, 'sec-fetch-dest': 'image' })
        expect(shown.headers['content-type']).toBe('image/png')
        expect(shown.body.equals(small)).toBe(true)
    })
})

it('converts once per picture, never an animated one, and stops the converter when unused', async () => {
    const view = pkg.createImageView({ workerIdleMs: 100, logger: { warn: vi.fn() } as any })
    try {
        const [a, b] = await Promise.all([view.get('a', png), view.get('a', png)])
        expect(a).toBe(b)
        expect(await view.get('a', png)).toBe(a)
        await vi.waitFor(() => expect(view.isWorkerRunning()).toBe(false), 5000)
        expect(await view.get('a', png)).toBe(a)
        expect(view.isWorkerRunning()).toBe(false)
        expect((await view.get('b', png))!.equals(a!)).toBe(true)

        const animated = makePng(400, chunk('acTL', Buffer.alloc(8)))
        expect(pkg.isConvertible(animated)).toBe(false)
        expect(await view.get('animated', animated)).toBeNull()

        // Not readable as an image: the page gets the file as it is, and the next one still works.
        const bad = Buffer.from(png)
        bad.writeUInt32BE(0, 16)
        expect(await view.get('bad', bad)).toBeNull()
        expect(await view.get('c', png)).not.toBeNull()
    } finally {
        view.close()
    }
})
