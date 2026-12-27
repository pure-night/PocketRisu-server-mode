import { expect, test, vi } from 'vitest'
import { fileURLToPath } from 'node:url'
import { join } from 'node:path'
import { readFile, writeFile, access } from 'node:fs/promises'
import { spawnServer } from './helpers/spawnServer.js'
import { createClient } from './helpers/client.js'
import { createSeedBackup } from './helpers/seed.js'
const { decodeRisuSave, encodeRisuSaveLegacy } = require('../../server/node/utils.cjs')

test('a chat write queued behind a snapshot restore cannot replace restored messages', async () => {
    const preload = fileURLToPath(new URL('./helpers/slow-decode-preload.cjs', import.meta.url))
    const srv = await spawnServer({env: { NODE_OPTIONS: '--require ' + JSON.stringify(preload) }})
    try {
        const client = await createClient(srv.port, srv.password)
        for (const messagesPerChat of [2, 4]) {
            expect((await client.importBackup(createSeedBackup({characterCount: 1, messagesPerChat}))).ok).toBe(true)
        }
        const { snapshots } = await (await client.fetch('/api/db/snapshots')).json()
        const key = snapshots.sort((a: any,b: any) => a.timestamp-b.timestamp)[0].key
        const path = '/api/chat-content/test-char-0/0'
        const headers = {
            'x-chat-id': 'chat-0-0', 'x-core-page': 'old',
            'x-core-key': (await readFile(join(srv.cwd, 'save', '__core_key'), 'utf8')).trim()
        }
        const get = async () => {
            const res = await client.fetch(path, {headers})
            expect(res.status).toBe(200)
            return decodeRisuSave(Buffer.from(await res.arrayBuffer()))
        }
        const before = await get()
        expect(before.message).toHaveLength(4)
        const save = () => client.fetch(path, {
            method: 'POST', headers: {...headers, 'content-type': 'application/json'}, body: JSON.stringify(before)
        })
        // Hold the storage queue in a binary chat decode. Enqueue restore first.
        await writeFile(join(srv.cwd, 'slow-decode'), '')
        const blocker = client.fetch(path, {
            method:'POST', headers: {...headers, 'content-type':'application/octet-stream'},
            body: new Uint8Array(encodeRisuSaveLegacy(before))
        })
        await vi.waitFor(() => access(join(srv.cwd, 'decode-entered')), {interval: 5})
        const restore = client.fetch('/api/db/snapshots/restore', {
            method:'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({key})
        })
        await new Promise(resolve => setTimeout(resolve, 40))
        const queued = save()
        expect((await blocker).status).toBe(200)
        expect((await restore).status).toBe(200)
        const response = await queued
        expect((await save()).status).toBe(423)
        const messages = (await get()).message.length
        const control = await client.fetch('/api/db/snapshots/restore', {
            method:'POST', headers: {'content-type':'application/json'}, body: JSON.stringify({key})
        })
        expect(control.status).toBe(200)
        expect((await get()).message).toHaveLength(2)
        expect({status: response.status, messages}).toEqual({status:503, messages:2})
    } finally {
        await srv.cleanup()
    }
})
