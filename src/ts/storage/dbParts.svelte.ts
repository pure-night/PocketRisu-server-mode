// References exist only in the sync response and the private diff baseline.
// A synchronous reader (including a V2 plugin, spread, snapshot, export or
// full encoder) must see a real value or throw, never an empty default.
import { untrack } from 'svelte'
import { Buffer } from 'buffer'
import { Sha256 } from '@aws-crypto/sha256-js'

type Ref = { __risuPart: string, hash: number }
type Slot = ReturnType<typeof slot>
const slots = new WeakMap<Function, Slot>()
const editing = new WeakSet<object>()
export function editParts(owner: object, active: boolean) {
    if (active) editing.add(owner)
    else editing.delete(owner)
}

const kinds = ['modules'] as const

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

function slot(ref: Ref) {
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
    }
    function get() {
        if (!held) {
            const request = new XMLHttpRequest()
            request.open('POST', '/api/db/parts', false)
            request.setRequestHeader('Content-Type', 'application/json')
            request.send(JSON.stringify({ keys: [ref.__risuPart] }))
            if (request.status !== 200) throw Error('Database part unavailable: ' + request.status)
            const value = JSON.parse(request.responseText)[ref.__risuPart]
            install(value, verify(ref, value))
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
            if (held && clean()) {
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
            const part = slot(owner[key])
            slots.set(part.get, part)
            Object.defineProperty(owner, key, { get: part.get, set: part.set, enumerable: true, configurable: true })
        }
    }
}

export function hasDeferred(owners: any[]) {
    return owners?.some(owner => parts(owner).length > 0)
}

export function deferred(owner: any, key: string) {
    return !!field(owner, key)
}

function parts(owner: any) {
    return Object.keys(owner ?? {}).map(key => field(owner, key)).filter(Boolean)
}

export async function loadParts(owners: any[]) {
    const pending = owners.flatMap(parts).filter(p => !p.loaded())
    if (!pending.length) return
    const keys = [...new Set(pending.map(p => p.ref.__risuPart))]
    const response = await fetch('/api/db/parts', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ keys }),
    })
    if (!response.ok) throw Error('Database parts unavailable: ' + response.status)
    const data = await response.json()
    const checked = pending.map(p => verify(p.ref, data[p.ref.__risuPart]))
    // Do not overwrite a synchronous read/edit made while the fetch ran.
    pending.forEach((p, i) => { if (!p.loaded()) p.install(JSON.parse(checked[i]), checked[i]) })
}

// Only a clean read cache may be evicted. A draft remains live across
// navigation, a failed save, or a rollback of the patcher's baseline.
export function releaseParts(owners: any[], keep: Set<any>) {
    untrack(() => {
        for (const owner of owners) if (!keep.has(owner) && !editing.has(owner)) {
            for (const part of parts(owner)) part.release()
        }
    })
}

export function compactOwner(owner: any, track = false, baseline?: any) {
    if (!owner) return owner
    const result: any = {}
    for (const key of Object.keys(owner)) {
        const part = field(owner, key)
        result[key] = !part || (baseline && !isPart(baseline[key])) ? owner[key] : track ? part.track() : part.compact()
    }
    return result
}

export function compactDatabase(db: any, baseline?: any) {
    const result = { ...db }
    for (const kind of kinds) if (Array.isArray(db[kind])) {
        const byId = new Map(baseline?.[kind]?.map((m: any) => [m.id, m]))
        result[kind] = db[kind].map((owner: any) => compactOwner(owner, false, byId.get(owner?.id)))
    }
    return result
}
