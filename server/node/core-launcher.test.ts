import { afterEach, expect, it, vi } from 'vitest'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import pkg from './core-launcher.cjs'

// Stands in for Chromium: answers every CDP command and writes down what it got.
const FAKE_BROWSER = `#!${process.execPath}
const fs = require('fs')
const out = fs.createWriteStream(null, { fd: 4 })
const reply = (msg) => out.write(JSON.stringify(msg) + '\\0')
const log = (line) => fs.appendFileSync(__dirname + '/log', JSON.stringify(line) + '\\n')
log({ tz: process.env.TZ ?? null })
let buf = ''
fs.createReadStream(null, { fd: 3 }).on('data', (d) => {
    buf += d
    let i
    while ((i = buf.indexOf('\\0')) >= 0) {
        const { id, method, params, sessionId } = JSON.parse(buf.slice(0, i))
        buf = buf.slice(i + 1)
        log({ method, params, sessionId })
        const result = method === 'Target.getTargets' ? { targetInfos: [{ type: 'page', targetId: 'p' }] }
            : method === 'Target.attachToTarget' ? { sessionId: 'page' } : {}
        reply({ id, result })
        if (method === 'Page.navigate') {
            reply({ method: 'Target.attachedToTarget', params: { sessionId: 'frame', targetInfo: { type: 'iframe' } }, sessionId: 'page' })
        }
    }
})
`

let dir = ''
let launcher: ReturnType<typeof pkg.createCoreLauncher> | null = null

afterEach(() => {
    launcher?.stop()
    launcher = null
    vi.unstubAllEnvs()
    rmSync(dir, { recursive: true, force: true })
})

it.skipIf(process.platform === 'win32')('runs the core page and plugin frames in the client timezone', async () => {
    dir = mkdtempSync(join(tmpdir(), 'core-launcher-test-'))
    const browser = join(dir, 'browser.cjs')
    writeFileSync(browser, FAKE_BROWSER)
    chmodSync(browser, 0o755)
    vi.stubEnv('RISU_CORE_CHROMIUM', browser)
    vi.stubEnv('RISU_CORE_LAUNCH', '')

    let timezone = 'Asia/Seoul'
    launcher = pkg.createCoreLauncher({
        getCoreUrl: () => 'http://localhost/core.html', mintToken: () => 'token', coreKey: 'key',
        isCoreConnected: () => true, getTimezone: () => timezone, logger: {} as any,
    })
    launcher.start()

    const log = (): any[] => existsSync(join(dir, 'log'))
        ? readFileSync(join(dir, 'log'), 'utf-8').split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []
    const zones = () => log().filter((l) => l.method === 'Emulation.setTimezoneOverride')
        .map((l) => [l.sessionId, l.params.timezoneId])

    await vi.waitFor(() => expect(zones()).toEqual([['page', 'Asia/Seoul'], ['frame', 'Asia/Seoul']]), 10_000)
    expect(log()[0]).toEqual({ tz: 'Asia/Seoul' })
    const methods = log().map((l) => l.method)
    expect(methods.indexOf('Emulation.setTimezoneOverride')).toBeLessThan(methods.indexOf('Page.navigate'))

    timezone = 'Asia/Tokyo'
    launcher.refreshTimezone()
    await vi.waitFor(() => expect(zones().slice(2)).toEqual([['page', 'Asia/Tokyo'], ['frame', 'Asia/Tokyo']]), 10_000)
})

it.skipIf(process.platform === 'win32')('starting again right after a stop waits for the old browser and starts one', async () => {
    dir = mkdtempSync(join(tmpdir(), 'core-launcher-test-'))
    const browser = join(dir, 'browser.cjs')
    writeFileSync(browser, FAKE_BROWSER)
    chmodSync(browser, 0o755)
    vi.stubEnv('RISU_CORE_CHROMIUM', browser)
    vi.stubEnv('RISU_CORE_LAUNCH', '')
    const l = launcher = pkg.createCoreLauncher({
        getCoreUrl: () => 'http://localhost/core.html', mintToken: () => 'token', coreKey: 'key',
        isCoreConnected: () => true, logger: {} as any,
    })
    l.start()
    await vi.waitFor(() => expect(l.getStatus().state).toBe('running'), 10_000)
    const first = l.getStatus().pid
    l.stop()
    l.start()
    l.start()
    await vi.waitFor(() => {
        expect(l.getStatus().state).toBe('running')
        expect(l.getStatus().pid).not.toBe(first)
    }, 10_000)
    expect(() => process.kill(first!, 0)).toThrow()
    const launches = () => readFileSync(join(dir, 'log'), 'utf-8').split('\n').filter((line) => line.startsWith('{"tz"')).length
    expect(launches()).toBe(2)

    // Stopped for good: a start asked for before that is dropped.
    l.stop()
    l.start()
    l.stop()
    await vi.waitFor(() => expect(l.getStatus().pid).toBeNull(), 10_000)
    expect(l.getStatus().state).toBe('stopped')
    expect(launches()).toBe(2)
})

it.skipIf(process.platform === 'win32')('on a new install the open browser loads the core page again once it is set up', async () => {
    dir = mkdtempSync(join(tmpdir(), 'core-launcher-test-'))
    const browser = join(dir, 'browser.cjs')
    writeFileSync(browser, FAKE_BROWSER)
    chmodSync(browser, 0o755)
    vi.stubEnv('RISU_CORE_CHROMIUM', browser)
    vi.stubEnv('RISU_CORE_LAUNCH', '')
    let setUp = false
    let minted = 0
    const l = launcher = pkg.createCoreLauncher({
        getCoreUrl: () => 'http://localhost/core.html', mintToken: () => `token${++minted}`, coreKey: 'key',
        isCoreConnected: () => false, isSetUp: () => setUp, logger: {} as any,
    })
    l.start()
    const navigations = () => readFileSync(join(dir, 'log'), 'utf-8').split('\n').filter((line) => line.includes('Page.navigate')).length
    await vi.waitFor(() => expect(l.getStatus().state).toBe('running'), 10_000)
    const pid = l.getStatus().pid
    await new Promise((r) => setTimeout(r, 1_500))
    expect(navigations()).toBe(1)
    setUp = true
    await vi.waitFor(() => expect(navigations()).toBe(2), 5_000)
    expect(minted).toBe(2)
    expect(l.getStatus()).toMatchObject({ pid, restarts: 0 })
})

it.skipIf(process.platform === 'win32')('removes profile folders of servers that are gone, and only those', async () => {
    dir = mkdtempSync(join(tmpdir(), 'core-launcher-test-'))
    const browser = join(dir, 'browser.cjs')
    writeFileSync(browser, FAKE_BROWSER)
    chmodSync(browser, 0o755)
    vi.stubEnv('RISU_CORE_CHROMIUM', browser)
    vi.stubEnv('RISU_CORE_LAUNCH', '')
    vi.stubEnv('TMPDIR', dir)
    const gone = join(dir, 'risu-core-99999999-abcdef')
    const running = join(dir, `risu-core-${process.ppid}-abcdef`)
    const other = join(dir, 'risu-core-abcdef')
    for (const path of [gone, running, other]) mkdirSync(path)
    launcher = pkg.createCoreLauncher({
        getCoreUrl: () => 'http://localhost/core.html', mintToken: () => 'token', coreKey: 'key',
        isCoreConnected: () => true, logger: {} as any,
    })
    launcher.start()
    expect([gone, running, other].map((path) => existsSync(path))).toEqual([false, true, true])
    await vi.waitFor(() => expect(launcher!.getStatus().state).toBe('running'), 10_000)
})
