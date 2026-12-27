import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { zipSync } from 'fflate'
import pkg from './core-browser.cjs'

const { downloadBrowser, findDownloadedBrowser, browserPlatform } = pkg
const URL_ = 'https://storage.googleapis.com/chrome-for-testing-public/1.2.3.4/linux64/chrome-headless-shell-linux64.zip'
const big = new Uint8Array(300_000).map((_, i) => (i * 7919) % 251)
const zip = (files: Record<string, Uint8Array>) => zipSync(files)
const good = zip({
    'chrome-headless-shell-linux64/chrome-headless-shell': big,
    'chrome-headless-shell-linux64/locales/ko.pak': new Uint8Array([1, 2, 3]),
})

let root = ''
beforeEach(() => { root = mkdtempSync(join(tmpdir(), 'core-browser-test-')) })
afterEach(() => { rmSync(root, { recursive: true, force: true }) })

function serve(body: Uint8Array, headers: Record<string, string> = {}, url = URL_) {
    return vi.fn(async (input: any) => String(input).endsWith('.json')
        ? Response.json({ channels: { Stable: { version: '1.2.3.4', downloads: { 'chrome-headless-shell': [{ platform: 'linux64', url }] } } } })
        : new Response(new ReadableStream({
            start(c) {
                for (let i = 0; i < body.length; i += 10_000) c.enqueue(body.slice(i, i + 10_000))
                c.close()
            },
        }), { headers: { 'content-length': String(body.length), 'x-goog-hash': `md5=${createHash('md5').update(body).digest('base64')}`, ...headers } })) as any
}

it('downloads the browser once and finds it afterwards', async () => {
    const seen: number[] = []
    expect(findDownloadedBrowser(root, 'linux64')).toBeNull()
    const file = await downloadBrowser(root, { target: 'linux64', fetchImpl: serve(good), onProgress: (p: number) => seen.push(p) })
    expect(file).toBe(join(root, '1.2.3.4', 'chrome-headless-shell-linux64', 'chrome-headless-shell'))
    expect(new Uint8Array(readFileSync(file))).toEqual(big)
    if (process.platform !== 'win32') expect(statSync(file).mode & 0o100).toBe(0o100)
    expect(findDownloadedBrowser(root, 'linux64')).toBe(file)
    expect(findDownloadedBrowser(root, 'win64')).toBeNull()
    expect(seen.at(-1)).toBe(100)
    expect(readdirSync(root)).toEqual(['1.2.3.4'])
})

it.each([
    ['cut short', () => serve(good.slice(0, -30), { 'content-length': String(good.length) })],
    ['damaged', () => serve(good, { 'x-goog-hash': `md5=${createHash('md5').update('other').digest('base64')}` })],
    ['without the program', () => serve(zip({ 'chrome-headless-shell-linux64/LICENSE': big }))],
    ['with a path outside the folder', () => serve(zip({ '../../escaped': big }))],
    ['from an unexpected address', () => serve(good, {}, 'https://example.com/chrome.zip')],
])('leaves nothing behind when the archive is %s', async (_, fetchImpl) => {
    await expect(downloadBrowser(root, { target: 'linux64', fetchImpl: fetchImpl() })).rejects.toThrow()
    expect(readdirSync(root)).toEqual([])
    expect(existsSync(join(root, '..', 'escaped'))).toBe(false)
    expect(findDownloadedBrowser(root, 'linux64')).toBeNull()
})

it('does not take an unfinished download for a browser', () => {
    mkdirSync(join(root, '.download', 'chrome-headless-shell-linux64', 'chrome-headless-shell'), { recursive: true })
    expect(findDownloadedBrowser(root, 'linux64')).toBeNull()
})

it('knows the platforms PocketRisu ships for', () => {
    expect(['win32-x64', 'linux-x64', 'linux-arm64', 'darwin-arm64'].map((p) => browserPlatform(...p.split('-') as [any, string])))
        .toEqual(['win64', 'linux64', 'linux-arm64', 'mac-arm64'])
    expect(browserPlatform('android' as any, 'arm64')).toBeNull()
})
