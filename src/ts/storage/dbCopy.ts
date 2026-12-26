// The browser's copy of database.bin, so a page load downloads only what
// changed since the last one. The server cuts the database into pieces and
// names each by hash; this keeps the last database with its piece list, sends
// the hashes, and puts the next database together from the pieces it already
// has plus the ones the server sends (server counterpart and wire format:
// server/node/db-sync.cjs).
//
// The copy is never a source of truth. Anything unexpected (no copy, a damaged
// one, no IndexedDB, an answer that does not fit) means a full download.
//
// It holds the same data the page has in memory, API keys included, so it is
// deleted as soon as the server no longer accepts this browser's login.

const HASH_BYTES = 16
const ENTRY_BYTES = HASH_BYTES + 5

/** Hashes of a database's pieces, HASH_BYTES each, and their lengths, in order. */
export interface DbPieceList {
    hashes: Uint8Array
    lengths: Uint32Array
}

export interface DbCopyInfo extends DbPieceList {
    etag: string
    size: number
}

/** Stored text and the server's hash of it, by key. */
export type PluginValues = Map<string, { text: string, hash: string }>

export interface DbCopyStore {
    /** The stored copy's description. The data is read separately, so a request can go out meanwhile. */
    info(): Promise<DbCopyInfo | null>
    /** The stored database, or null when it is not the one `info` describes. */
    data(info: DbCopyInfo): Promise<Uint8Array | null>
    put(info: DbCopyInfo, data: Uint8Array): Promise<void>
    /** Every plugin storage value of the last load, for the same purpose; null when there is none. */
    plugins(): Promise<PluginValues | null>
    putPlugins(values: PluginValues): Promise<void>
    clear(): Promise<void>
}

function hashAt(bytes: Uint8Array, offset: number): string {
    let hash = ''
    for (let i = offset; i < offset + HASH_BYTES; i++) hash += String.fromCharCode(bytes[i])
    return hash
}

/** Puts a sync answer together; throws when it does not fit the copy. */
export function assembleDatabase(body: Uint8Array, copy: DbPieceList | null, copyData: Uint8Array | null): DbPieceList & { data: Uint8Array } {
    const view = new DataView(body.buffer, body.byteOffset, body.byteLength)
    const count = view.getUint32(0, true)
    let next = 4 + count * ENTRY_BYTES
    if (next > body.byteLength) throw new Error('database sync answer is cut short')

    const held = new Map<string, number>()
    if (copy && copyData) {
        let offset = 0
        for (let i = 0; i < copy.lengths.length; i++) {
            held.set(hashAt(copy.hashes, i * HASH_BYTES), offset)
            offset += copy.lengths[i]
        }
    }

    const hashes = new Uint8Array(count * HASH_BYTES)
    const lengths = new Uint32Array(count)
    let size = 0
    for (let i = 0; i < count; i++) {
        const at = 4 + i * ENTRY_BYTES
        hashes.set(body.subarray(at, at + HASH_BYTES), i * HASH_BYTES)
        lengths[i] = view.getUint32(at + HASH_BYTES, true)
        size += lengths[i]
    }

    const data = new Uint8Array(size)
    let offset = 0
    for (let i = 0; i < count; i++) {
        const length = lengths[i]
        if (body[4 + i * ENTRY_BYTES + HASH_BYTES + 4] === 1) {
            if (next + length > body.byteLength) throw new Error('database sync answer is cut short')
            data.set(body.subarray(next, next + length), offset)
            next += length
        } else {
            const from = held.get(hashAt(hashes, i * HASH_BYTES))
            if (from === undefined || !copyData) throw new Error('database sync answer names a piece this browser does not have')
            data.set(copyData.subarray(from, from + length), offset)
        }
        offset += length
    }
    if (next !== body.byteLength) throw new Error('database sync answer has extra data')
    return { hashes, lengths, data }
}

// ── IndexedDB store ─────────────────────────────────────────────────────────

const DB_NAME = 'pocketrisu-db-copy'
const STORE = 'copy'
// IndexedDB can stop answering (Safari, a blocked upgrade). The page load must
// not wait for it: it downloads everything instead.
const STORE_TIMEOUT_MS = 5_000

function within<T>(work: Promise<T>): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | undefined
    const timeout = new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error('IndexedDB did not answer')), STORE_TIMEOUT_MS)
    })
    return Promise.race([work, timeout]).finally(() => clearTimeout(timer))
}

function open(): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
        const request = indexedDB.open(DB_NAME, 1)
        request.onupgradeneeded = () => { request.result.createObjectStore(STORE) }
        request.onsuccess = () => resolve(request.result)
        request.onerror = () => reject(request.error)
    })
}

async function run<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T> | void): Promise<T | undefined> {
    const db = await open()
    try {
        return await new Promise<T | undefined>((resolve, reject) => {
            const tx = db.transaction(STORE, mode)
            const request = work(tx.objectStore(STORE))
            tx.oncomplete = () => resolve(request ? request.result : undefined)
            tx.onerror = () => reject(tx.error)
            tx.onabort = () => reject(tx.error)
        })
    } finally {
        db.close()
    }
}

async function pipe(bytes: Uint8Array, transform: CompressionStream | DecompressionStream): Promise<Uint8Array> {
    const stream = new Blob([bytes as BlobPart]).stream().pipeThrough(transform as TransformStream<Uint8Array, Uint8Array>)
    return new Uint8Array(await new Response(stream).arrayBuffer())
}

export function isDbCopySupported(): boolean {
    return typeof indexedDB !== 'undefined' && typeof CompressionStream !== 'undefined' && typeof DecompressionStream !== 'undefined'
}

export const indexedDbCopy: DbCopyStore = {
    async info() {
        return await within(run<DbCopyInfo>('readonly', (store) => store.get('info'))) ?? null
    },
    async data(info) {
        const record = await within(run<{ etag: string, gzip: Uint8Array }>('readonly', (store) => store.get('data')))
        if (!record || record.etag !== info.etag) return null
        // gzip carries its own checksum, so damaged data throws here.
        const data = await pipe(record.gzip, new DecompressionStream('gzip'))
        return data.byteLength === info.size ? data : null
    },
    async put(info, data) {
        const gzip = await pipe(data, new CompressionStream('gzip'))
        await run('readwrite', (store) => {
            store.put(info, 'info')
            store.put({ etag: info.etag, gzip }, 'data')
        })
    },
    async plugins() {
        const gzip = await within(run<Uint8Array>('readonly', (store) => store.get('plugins')))
        if (!gzip) return null
        const lines = new TextDecoder().decode(await pipe(gzip, new DecompressionStream('gzip'))).split('\n')
        return new Map(lines.filter(Boolean).map((line) => {
            const [key, text, hash] = JSON.parse(line)
            return [key, { text, hash }]
        }))
    },
    async putPlugins(values) {
        const parts: string[] = []
        for (const [key, { text, hash }] of values) parts.push(JSON.stringify([key, text, hash]) + '\n')
        const stream = new Blob(parts).stream().pipeThrough(new CompressionStream('gzip') as TransformStream<Uint8Array, Uint8Array>)
        const gzip = new Uint8Array(await new Response(stream).arrayBuffer())
        await run('readwrite', (store) => { store.put(gzip, 'plugins') })
    },
    async clear() {
        await within(run('readwrite', (store) => { store.clear() }))
    },
}
