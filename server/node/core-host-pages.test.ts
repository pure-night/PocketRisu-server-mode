import { expect, test, vi } from 'vitest'
import { EventEmitter } from 'node:events'
import { mkdtempSync, rmSync } from 'node:fs'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { pluginPermissions } from '../../src/ts/plugins/apiV3/pluginPermissionCache'
import pkg from './core-host.cjs'

function setup() {
    const savePath = mkdtempSync(join(tmpdir(), 'core-pages-'))
    const host = pkg.createCoreHost({savePath, checkAuth: async () => true, logger: {}})
    const server = new EventEmitter()
    const socket = () => Object.assign(new EventEmitter(), {send: vi.fn(), readyState: 1, OPEN: 1})
    let core = socket()
    const req = Object.assign(new EventEmitter(), {headers: {}})
    const res = Object.assign(new EventEmitter(), {setHeader: vi.fn(), write: vi.fn(() => true)})
    const ws = createRequire(import.meta.url)('ws')
    const upgrade = vi.spyOn(ws.WebSocketServer.prototype, 'handleUpgrade')
        .mockImplementation((...args: any[]) => args[3](core))
    let events: any
    host.attachRoutes({post() {}, delete() {}, get(path: string, fn: Function) {
        if (path === '/api/core/events') events = fn
    }})
    host.attachWebSocket(server)
    function connect(id: string) {
        const page = {headers:{'x-core-key': host.getCoreKey(), 'x-core-page': id}}
        host.noteCorePage(page)
        core.emit('close')
        core = socket()
        server.emit('upgrade', {url: '/api/core/ws', headers: {}}, {}, null)
        core.emit('message', JSON.stringify({type:'hello', key:host.getCoreKey(), page:id, jobs:[]}))
        return {page, core}
    }
    function cleanup() {
        upgrade.mockRestore()
        req.emit('close')
        core.emit('close')
        server.emit('close')
        rmSync(savePath, { recursive:true, force:true })
    }
    return {host, connect, subscribe: () => events(req, res), res, cleanup}
}

test('every plugin permission is asked on the client', async () => {
    const {connect, subscribe, res, cleanup} = setup()
    try {
        const {core} = connect('first')
        await subscribe()
        for (const permission of pluginPermissions) {
            const key = 'a'.repeat(64) + '_' + permission
            core.emit('message', JSON.stringify({ type:'permission-request', key, pluginName:'sample', permission }))
            expect(JSON.stringify(res.write.mock.calls)).toContain(key)
        }
    } finally { cleanup() }
})

const discard = JSON.stringify({type:'reload-page', discard:true})
test('a page that was still loading during the restore reloads once it connects', () => {
    const {host, connect, cleanup} = setup()
    try {
        host.noteCorePage({headers:{'x-core-key': host.getCoreKey(), 'x-core-page': 'loading'}})
        host.reloadStaleCore()
        expect(connect('loading').core.send).toHaveBeenCalledWith(discard)
        expect(connect('fresh').core.send).not.toHaveBeenCalledWith(discard)
    } finally { cleanup() }
})

test('a late save from a dead page must not discard the replacement page', async () => {
    vi.useFakeTimers()
    const {host, connect, cleanup} = setup()
    try {
        const first = connect('old')
        host.reloadStaleCore()
        expect(first.core.send).toHaveBeenCalledWith(discard)
        const next = connect('fresh')
        await vi.advanceTimersByTimeAsync(3100)
        expect(host.isStaleCorePage(next.page)).toBe(false)
        expect(host.isStaleCorePage(first.page)).toBe(true)
        expect(next.core.send).not.toHaveBeenCalledWith(discard)
    } finally { cleanup(); vi.useRealTimers() }
})

test('a second restore also reloads the page that booted between restores', () => {
    const {host, connect, cleanup} = setup()
    try {
        const first = connect('old')
        host.reloadStaleCore()
        expect(first.core.send).toHaveBeenCalledWith(discard)
        const next = connect('second')
        host.reloadStaleCore()
        expect(host.isStaleCorePage(next.page)).toBe(true)
        expect(next.core.send).toHaveBeenCalledWith(discard)
    } finally { cleanup() }
})

test('a failed discard followed by a quick reconnect still reloads a stale page', async () => {
    vi.useFakeTimers()
    const {host, connect, cleanup} = setup()
    try {
        const first = connect('old')
        first.core.send.mockImplementationOnce(() => { throw Error('socket closed') })
        host.reloadStaleCore()
        expect(first.core.send).toHaveBeenCalledWith(JSON.stringify({type:'reload-page', discard:true}))
        first.core.emit('close')
        await vi.advanceTimersByTimeAsync(2000)
        const retry = connect('old')
        await vi.advanceTimersByTimeAsync(10000)
        expect(retry.core.send).toHaveBeenCalledWith(JSON.stringify({type:'reload-page', discard:true}))
    } finally { cleanup(); vi.useRealTimers() }
})
