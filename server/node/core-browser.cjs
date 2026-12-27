'use strict'

// A browser for the core when the server PC has none: Chrome Headless Shell from
// Google's Chrome for Testing, the same Chromium without windows. Kept in the app
// folder, outside save/, so backups do not grow and updates leave it alone.

const crypto = require('crypto')
const fs = require('fs')
const path = require('path')
const { Unzip, UnzipInflate } = require('fflate')

const VERSIONS_URL = 'https://googlechromelabs.github.io/chrome-for-testing/last-known-good-versions-with-downloads.json'
const PLATFORMS = {
    'win32-x64': 'win64',
    'win32-ia32': 'win32',
    'linux-x64': 'linux64',
    'linux-arm64': 'linux-arm64',
    'darwin-arm64': 'mac-arm64',
    'darwin-x64': 'mac-x64',
}
const STALL_MS = 60_000

function browserPlatform(platform = process.platform, arch = process.arch) {
    return PLATFORMS[`${platform}-${arch}`] ?? null
}

function executableIn(dir, target) {
    return path.join(dir, `chrome-headless-shell-${target}`, target.startsWith('win') ? 'chrome-headless-shell.exe' : 'chrome-headless-shell')
}

/** The browser downloaded earlier. Its folder gets this name only once complete. */
function findDownloadedBrowser(root, target = browserPlatform()) {
    if (!target) return null
    let names = []
    try { names = fs.readdirSync(root) } catch {}
    for (const name of names) {
        if (!/^\d+(\.\d+)+$/.test(name)) continue
        const file = executableIn(path.join(root, name), target)
        if (fs.existsSync(file)) return file
    }
    return null
}

/** Downloads and unpacks it at once, so neither the archive nor a file is ever held whole. */
async function downloadBrowser(root, { target = browserPlatform(), onProgress, signal, fetchImpl = fetch } = {}) {
    if (!target) throw new Error(`No browser to download for ${process.platform}-${process.arch}`)
    const stalled = new AbortController()
    let timer = setTimeout(() => stalled.abort(new Error('The download stalled')), STALL_MS)
    const abort = AbortSignal.any([stalled.signal, ...(signal ? [signal] : [])])
    const tmp = path.join(root, '.download')
    const open = new Set()
    try {
        const list = await fetchImpl(VERSIONS_URL, { signal: abort })
        if (!list.ok) throw new Error(`Version list: HTTP ${list.status}`)
        const stable = (await list.json())?.channels?.Stable
        const url = stable?.downloads?.['chrome-headless-shell']?.find((d) => d.platform === target)?.url
        if (!/^\d+(\.\d+)+$/.test(stable?.version ?? '') || !url?.startsWith('https://storage.googleapis.com/chrome-for-testing-public/')) {
            throw new Error('Unexpected version list')
        }

        const response = await fetchImpl(url, { signal: abort })
        if (!response.ok) throw new Error(`Browser: HTTP ${response.status}`)
        const total = Number(response.headers.get('content-length')) || 0
        const expectedMd5 = /md5=([A-Za-z0-9+/=]+)/.exec(response.headers.get('x-goog-hash') ?? '')?.[1]

        fs.rmSync(tmp, { recursive: true, force: true })
        fs.mkdirSync(tmp, { recursive: true })
        let failure = null
        const unzip = new Unzip((file) => {
            const dest = path.join(tmp, file.name)
            if (!dest.startsWith(tmp + path.sep)) throw new Error(`Unexpected path in the browser archive: ${file.name}`)
            if (file.name.endsWith('/')) return
            fs.mkdirSync(path.dirname(dest), { recursive: true })
            const fd = fs.openSync(dest, 'w', 0o755)
            open.add(fd)
            file.ondata = (err, chunk, final) => {
                if (err) { failure ??= err; return }
                if (chunk.length) fs.writeSync(fd, chunk)
                if (final) { open.delete(fd); fs.closeSync(fd) }
            }
            file.start()
        })
        unzip.register(UnzipInflate)

        const md5 = crypto.createHash('md5')
        let received = 0
        let shown = -1
        for await (const chunk of response.body) {
            timer.refresh()
            md5.update(chunk)
            received += chunk.length
            unzip.push(chunk)
            if (failure) throw failure
            const percent = total ? Math.floor(received / total * 100) : 0
            if (percent !== shown) onProgress?.(shown = percent)
        }
        unzip.push(new Uint8Array(0), true)
        if (failure) throw failure
        if (total && received !== total) throw new Error(`The download ended early (${received} of ${total} bytes)`)
        if (expectedMd5 && md5.digest('base64') !== expectedMd5) throw new Error('The downloaded browser is damaged')
        if (open.size > 0 || !fs.existsSync(executableIn(tmp, target))) throw new Error('The browser archive is incomplete')

        const dir = path.join(root, stable.version)
        fs.rmSync(dir, { recursive: true, force: true })
        fs.renameSync(tmp, dir)
        return executableIn(dir, target)
    } catch (err) {
        for (const fd of open) try { fs.closeSync(fd) } catch {}
        fs.rmSync(tmp, { recursive: true, force: true })
        throw stalled.signal.aborted ? stalled.signal.reason : err
    } finally {
        clearTimeout(timer)
    }
}

module.exports = { browserPlatform, findDownloadedBrowser, downloadBrowser }
