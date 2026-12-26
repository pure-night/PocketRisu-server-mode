'use strict';

// Generated images are PNGs of over a megabyte. For looking at them a page gets
// a WebP of the same size in pixels, about a ninth of that. Only <img> and the
// like: a download, a plugin or anything else that reads the file at the same
// address gets the stored one (browsers say which it is in Sec-Fetch-Dest).
// The copies are kept in memory only; browsers keep theirs, so few are remade.

const { Worker, isMainThread, parentPort } = require('worker_threads');

const QUALITY = 90;
const MIN_BYTES = 100 * 1024;
const CACHE_MAX_BYTES = 48 * 1024 * 1024;
// The converter's memory never shrinks, so it goes away between uses.
const WORKER_IDLE_MS = 60_000;

if (!isMainThread) {
    const ready = require('wasm-vips')();
    parentPort.on('message', async ({ id, png }) => {
        let image;
        try {
            const vips = await ready;
            image = vips.Image.newFromBuffer(png);
            const webp = Uint8Array.from(image.writeToBuffer('.webp', { Q: QUALITY }));
            parentPort.postMessage({ id, webp }, [webp.buffer]);
        } catch (error) {
            parentPort.postMessage({ id, error: String(error?.message ?? error) });
        } finally {
            image?.delete();
        }
    });
}

function isForViewing(req) {
    return req.headers['sec-fetch-dest'] === 'image';
}

/** A PNG worth converting: big enough, and not animated (acTL comes before the pixels). */
function isConvertible(binary) {
    if (binary.length < MIN_BYTES || binary.readUInt32BE(0) !== 0x89504e47) return false;
    for (let at = 8; at + 8 <= binary.length;) {
        const type = binary.toString('latin1', at + 4, at + 8);
        if (type === 'acTL') return false;
        if (type === 'IDAT') return true;
        at += 12 + binary.readUInt32BE(at);
    }
    return false;
}

function createImageView({ logger = console, workerIdleMs = WORKER_IDLE_MS } = {}) {
    const cache = new Map();   // key -> WebP, or null when it would not be smaller
    const building = new Map();
    const waiting = new Map(); // id -> settle
    let cacheBytes = 0;
    let nextId = 0;
    let worker = null;
    let idleTimer = null;

    function stopWorker(reason) {
        const old = worker;
        worker = null;
        clearTimeout(idleTimer);
        for (const settle of waiting.values()) settle({ error: reason });
        waiting.clear();
        void old?.terminate();
    }

    function getWorker() {
        if (worker) return worker;
        const started = worker = new Worker(__filename);
        started.unref();
        started.on('message', (msg) => {
            waiting.get(msg.id)?.(msg);
            waiting.delete(msg.id);
            if (waiting.size > 0) return;
            clearTimeout(idleTimer);
            idleTimer = setTimeout(() => stopWorker('idle'), workerIdleMs);
            idleTimer.unref();
        });
        const failed = (error) => { if (worker === started) stopWorker(String(error?.message ?? error)); };
        started.on('error', failed);
        started.on('exit', () => failed('converter stopped'));
        return started;
    }

    function convert(png) {
        return new Promise((resolve, reject) => {
            const id = ++nextId;
            waiting.set(id, ({ webp, error }) => webp ? resolve(Buffer.from(webp.buffer)) : reject(new Error(error)));
            clearTimeout(idleTimer);
            try {
                getWorker().postMessage({ id, png });
            } catch (error) {
                waiting.delete(id);
                reject(error);
            }
        });
    }

    function remember(key, webp) {
        cache.set(key, webp);
        cacheBytes += webp?.length ?? 0;
        for (const [oldKey, old] of cache) {
            if (cacheBytes <= CACHE_MAX_BYTES && cache.size <= 5000) break;
            cache.delete(oldKey);
            cacheBytes -= old?.length ?? 0;
        }
    }

    /** The WebP to show for this file, or null to send the file itself. */
    async function get(key, binary) {
        if (cache.has(key)) {
            const hit = cache.get(key);
            cache.delete(key);
            cache.set(key, hit);
            return hit;
        }
        if (!isConvertible(binary)) return null;
        let build = building.get(key);
        if (!build) {
            build = convert(binary).then((webp) => {
                const result = webp.length < binary.length ? webp : null;
                remember(key, result);
                return result;
            }).catch((error) => {
                logger.warn('[Asset] WebP copy failed, sending original:', error?.message ?? error);
                return null;
            }).finally(() => building.delete(key));
            building.set(key, build);
        }
        return build;
    }

    return { get, close: () => stopWorker('closed'), isWorkerRunning: () => worker !== null };
}

if (isMainThread) module.exports = { createImageView, isForViewing, isConvertible };
