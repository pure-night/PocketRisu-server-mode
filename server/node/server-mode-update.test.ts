import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createRequire } from 'node:module'

const { createServerModeUpdate, compareVersions } = createRequire(import.meta.url)('./server-mode-update.cjs')

const REPO = 'owner/fork'
const WIN = 'PocketRisu-server-mode-v1.19.0.9-win-x64.zip'
let root: string

function writePackage(build: number, version = '1.19.0', repo = REPO) {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version, serverMode: { build, repo } }))
}

function release(tag = 'v1.19.0.9', assets = [WIN]) {
    return {
        ok: true,
        json: async () => ({ tag_name: tag, published_at: '2026-12-27T00:00:00Z', assets: assets.map(name => ({ name, state: 'uploaded' })) }),
    }
}

function make(fetchImpl: any, extra = {}) {
    return createServerModeUpdate({
        root, deploymentType: 'portable', platform: 'win32', arch: 'x64', logger: { error: () => {} }, fetchImpl, ...extra,
    })
}

beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'smu-'))
    writePackage(8)
})
afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

describe('server mode updates', () => {
    it('offers a newer published release of the fork, never upstream', async () => {
        const fetchImpl = vi.fn(async () => release())
        const update = make(fetchImpl)
        expect(await update.check()).toMatchObject({
            currentVersion: '1.19.0.8', latestVersion: '1.19.0.9', hasUpdate: true, canSelfUpdate: true,
            releaseUrl: `https://github.com/${REPO}/releases/tag/v1.19.0.9`,
        })
        expect(fetchImpl.mock.calls.map((c: any[]) => c[0])).toEqual([`https://api.github.com/repos/${REPO}/releases/latest`])
        expect(update.getAsset()).toEqual({ filename: WIN, url: `https://github.com/${REPO}/releases/download/v1.19.0.9/${WIN}` })
    })

    it('stays quiet while the running version is ahead of the published one', async () => {
        writePackage(10)
        expect(await make(async () => release()).check()).toMatchObject({ currentVersion: '1.19.0.10', hasUpdate: false, canSelfUpdate: false })
    })

    it('only links to the release when this platform has no package in it', async () => {
        const update = make(async () => release(), { platform: 'darwin', arch: 'arm64' })
        expect(await update.check()).toMatchObject({ hasUpdate: true, canSelfUpdate: false })
        expect(update.getAsset()).toBeNull()
    })

    it('only links to the release when not installed as a portable', async () => {
        expect(await make(async () => release(), { deploymentType: 'docker' }).check()).toMatchObject({ hasUpdate: true, canSelfUpdate: false })
    })

    it('asks GitHub once an hour, also after a failure, unless asked for a fresh answer', async () => {
        let time = 0
        const fetchImpl = vi.fn(async (): Promise<any> => ({ ok: false, status: 403 }))
        const update = make(fetchImpl, { now: () => time })
        expect(await update.check()).toMatchObject({ hasUpdate: false })
        await update.check()
        expect(fetchImpl).toHaveBeenCalledTimes(1)
        fetchImpl.mockImplementation(async () => release())
        expect(await update.check({ fresh: true })).toMatchObject({ hasUpdate: true })
        time = 60 * 60 * 1000
        await update.check()
        expect(fetchImpl).toHaveBeenCalledTimes(3)
    })

    it('notices an update made from outside without asking again', async () => {
        const update = make(async () => release())
        expect((await update.check()).hasUpdate).toBe(true)
        writePackage(9)
        expect(await update.check()).toMatchObject({ currentVersion: '1.19.0.9', hasUpdate: false })
    })

    it('ignores a release whose tag is not a server mode version', async () => {
        expect(await make(async () => release('v1.20.0')).check()).toMatchObject({ hasUpdate: false })
    })

    it('asks nobody when turned off or without a repository', async () => {
        const fetchImpl = vi.fn(async () => release())
        expect(await make(fetchImpl, { disabled: true }).check()).toMatchObject({ currentVersion: '1.19.0.8', hasUpdate: false, disabled: true })
        writePackage(8, '1.19.0', 'not a repo')
        expect(await make(fetchImpl).check()).toMatchObject({ hasUpdate: false })
        expect(fetchImpl).not.toHaveBeenCalled()
    })

    it('compares by number, base version first', () => {
        expect(compareVersions('1.19.0.10', '1.19.0.9')).toBeGreaterThan(0)
        expect(compareVersions('1.20.0.1', '1.19.0.12')).toBeGreaterThan(0)
        expect(compareVersions('1.19.0.9', '1.19.0.9')).toBe(0)
    })
})
