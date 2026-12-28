// References exist only in the sync response and the private diff baseline.
// A synchronous reader (including a V2 plugin, spread, snapshot, export or
// full encoder) must see a real value or throw, never an empty default.
import { untrack } from 'svelte'
import { Buffer } from 'buffer'
import { Sha256 } from '@aws-crypto/sha256-js'

type Ref = { __risuPart: string, hash: number }
type Slot = ReturnType<typeof slot>
const slots = new WeakMap<Function, Slot>()
// V2 hands out live arrays. A plugin can keep one across an await and
// mutate it after navigation. Do not detach those arrays behind its back.
let livePlugin = false
export function retainPluginParts(enabled: boolean) {
    livePlugin = enabled
}

const editing = new WeakSet<object>()
const active = new WeakSet<object>()
export function editParts(owner: object, active: boolean) {
    for (const part of parts(owner)) {
        if (active) editing.add(part)
        else editing.delete(part)
    }
}

const kinds = ['modules', 'characters'] as const

export function isPart(value: any): value is Ref {
    return value && typeof value === 'object' && typeof value.__risuPart === 'string'
        && Number.isInteger(value.hash)
}

function verify(ref: Ref, value: any) {
    if (!Array.isArray(value) && typeof value !== 'string') throw Error('Missing database part')
    const json = JSON.stringify(value)
    const hash = new Sha256()
    hash.update(json)
    if (Buffer.from(hash.digestSync()).toString('hex') !== ref.__risuPart) throw Error('Database part mismatch')
    return json
}

function slot(ref: Ref, owner: any) {
    let held: { value: any } | undefined
    let original: string
    let revision = $state(0)
    function install(value: any, json: string) {
        const cell = $state({ value })
        held = cell
        original = json
        // A first read can be inside a derived expression. Subscribe the
        // save tracker to nested mutations outside that expression.
        queueMicrotask(() => revision++)
        // Exports, plugin snapshots and whole-list saves also read owners
        // outside the current selection. Evict these after the read finishes.
        setTimeout(() => {
            const part = slots.get(get)
            if (part && !active.has(part) && !editing.has(part)) part.release()
        }, 1000)
    }
    function get() {
        if (!held) {
            readPartsNow([owner])
        }
        return held.value
    }
    function set(value: any) {
        get()
        held.value = value
    }
    const clean = () => !held || JSON.stringify(held.value) === original
    return {
        ref, get, set, install,
        loaded: () => !!held,
        track() { void revision; return held?.value },
        compact: () => clean() ? ref : held.value,
        release() {
            if (held && !livePlugin && clean()) {
                held = undefined
                original = undefined
                queueMicrotask(() => revision++)
            }
        },
    }
}

function field(owner: any, key: string) {
    return slots.get(Object.getOwnPropertyDescriptor(owner, key)?.get)
}

export function installParts(db: any) {
    for (const kind of kinds) for (const owner of db[kind] ?? []) {
        for (const key of Object.keys(owner ?? {})) {
            if (field(owner, key) || !isPart(owner[key])) continue
            const part = slot(owner[key], owner)
            slots.set(part.get, part)
            Object.defineProperty(owner, key, { get: part.get, set: part.set, enumerable: true, configurable: true })
        }
    }
}

// A nested patch against an unloaded array has no local pre-image.
// Metadata and chat changes can still use the usual incremental path.
export function needsPartRebase(db: any, path: string) {
    const [, kind, index, key] = path.split('/')
    if (kind !== 'modules' && kind !== 'characters') return false
    const owners = db[kind]
    if (index === undefined) return owners?.some((owner: any) => parts(owner).length > 0)
    const owner = owners?.[index]
    if (!owner) return false
    return key === undefined ? parts(owner).length > 0 : deferred(owner, key)
}

export function deferred(owner: any, key: string) {
    return !!field(owner, key)
}

function parts(owner: any) {
    return Object.keys(owner ?? {}).map(key => field(owner, key)).filter(Boolean)
}

export function openingParts(db: any, char: any) {
    const linked = new Set([...(db.enabledModules ?? []), ...(char?.modules ?? []),
        ...(char?.chats?.[char.chatPage]?.modules ?? []),
        ...(db.moduleIntergration?.split(',').map((s: string) => s.trim()) ?? [])])
    return [char, ...(db.modules ?? []).filter((m: any) => linked.has(m.id) || linked.has(m.namespace))]
}

// Synchronous APIs must return the actual body. Batch all missing fields
// of the owner in one trip.
export function readPartsNow(owners: any[]) {
    const pending = owners.flatMap(parts).filter(p => !p.loaded())
    if (!pending.length) return
    const request = new XMLHttpRequest()
    request.open('POST', '/api/db/parts', false)
    request.setRequestHeader('Content-Type', 'application/json')
    request.send(JSON.stringify({ keys: pending.map(p => p.ref.__risuPart) }))
    if (request.status !== 200) throw Error('Database parts unavailable: ' + request.status)
    acceptParts(pending, JSON.parse(request.responseText))
}

export class PartConflict extends Error {}

export async function loadParts(owners: any[]) {
    const pending = owners.flatMap(parts).filter(p => !p.loaded())
    if (!pending.length) return
    const keys = [...new Set(pending.map(p => p.ref.__risuPart))]
    const response = await fetch('/api/db/parts', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys }),
    })
    if (response.status === 409) throw new PartConflict('Database changed while reading parts')
    if (!response.ok) throw Error('Database parts unavailable: ' + response.status)
    acceptParts(pending, await response.json())
}

function acceptParts(pending: Slot[], data: any) {
    const checked = pending.map(p => verify(p.ref, data[p.ref.__risuPart]))
    // Do not overwrite a synchronous read/edit made while the fetch ran.
    pending.forEach((p, i) => { if (!p.loaded()) p.install(JSON.parse(checked[i]), checked[i]) })
}

// Only a clean read cache may be evicted. A draft remains live across
// navigation, a failed save, or a rollback of the patcher's baseline.
export function releaseParts(owners: any[], keep: Set<any>) {
    untrack(() => {
        for (const owner of owners) for (const part of parts(owner)) {
            if (keep.has(owner)) active.add(part)
            else {
                active.delete(part)
                if (!editing.has(part)) part.release()
            }
        }
    })
}

export function compactOwner(owner: any, track = false, baseline?: any) {
    if (!owner) return owner
    const result: any = {}
    for (const key of Object.keys(owner)) {
        const part = field(owner, key)
        if (!part || (baseline && !isPart(baseline[key]))) result[key] = owner[key]
        else result[key] = track ? part.track() : part.compact()
    }
    return result
}

export function compactDatabase(db: any, baseline?: any) {
    const result = { ...db }
    for (const kind of kinds) if (Array.isArray(db[kind])) {
        const id = kind === 'characters' ? 'chaId' : 'id'
        const byId = new Map(baseline?.[kind]?.map((m: any) => [m?.[id], m]))
        result[kind] = db[kind].map((owner: any) => compactOwner(owner, false, byId.get(owner?.[id])))
    }
    return result
}
