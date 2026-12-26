'use strict';

// Plugin code stays on the server.
//
// API v3 plugins run only in the core, yet every client used to load the code
// of all of them with the database (over 20 MB here) and hold it twice, for
// itself and for the save diff. In the database pages load, such a plugin
// carries `scriptRef: { sha256, length }` in place of `script`; the code is a
// kv row named by its hash. v2 plugins still run in the client and keep theirs.
//
// database.bin on disk keeps the full code, so backups, exports and an older
// server read it as before. The rows here can always be rebuilt from it.

const crypto = require('crypto');

const PREFIX = 'plugin-code/';
// A page uploads new code just before the save that refers to it, so a row
// nothing refers to yet may still be needed.
const KEEP_UNUSED_MS = 7 * 24 * 60 * 60 * 1000;
const SHA256 = /^[0-9a-f]{64}$/;

const isRef = (ref) => !!ref && typeof ref === 'object' && SHA256.test(ref.sha256);

// The same entry with one field swapped in place, so that putting the code
// back gives exactly the object it was taken from.
function swapField(plugin, from, to, value) {
    return Object.fromEntries(Object.entries(plugin)
        .filter(([key]) => key !== to)
        .map(([key, held]) => key === from ? [to, value] : [key, held]));
}

function createPluginCodeStore({ kvGet, kvSet, kvSize, kvList, kvDel, kvGetUpdatedAt, now = Date.now }) {
    const has = (sha256) => SHA256.test(sha256) && kvSize(PREFIX + sha256) !== null;

    function put(script) {
        const bytes = Buffer.from(script, 'utf-8');
        const sha256 = crypto.createHash('sha256').update(bytes).digest('hex');
        if (!has(sha256)) kvSet(PREFIX + sha256, bytes);
        return { sha256, length: script.length };
    }

    /** The code's bytes, or null. */
    function get(sha256) {
        return SHA256.test(sha256) ? kvGet(PREFIX + sha256) : null;
    }

    /** What pages load. Never changes `db`. */
    function strip(db) {
        if (!Array.isArray(db?.plugins)) return db;
        return {
            ...db,
            plugins: db.plugins.map((plugin) => {
                if (plugin?.version !== '3.0' || typeof plugin.script !== 'string' || !plugin.script) return plugin;
                // UTF-8 cannot carry half a character; such code stays inline.
                if (!plugin.script.isWellFormed()) return plugin;
                return swapField(plugin, 'script', 'scriptRef', put(plugin.script));
            }),
        };
    }

    /** What goes to disk. Throws rather than writing a plugin without its code. */
    function hydrate(db) {
        if (!Array.isArray(db?.plugins)) return db;
        return {
            ...db,
            plugins: db.plugins.map((plugin) => {
                if (!plugin || !('scriptRef' in plugin)) return plugin;
                if (typeof plugin.script === 'string' && plugin.script) {
                    const { scriptRef, ...rest } = plugin;
                    return rest;
                }
                const code = isRef(plugin.scriptRef) ? get(plugin.scriptRef.sha256)?.toString('utf-8') : undefined;
                if (code === undefined || code.length !== plugin.scriptRef.length) {
                    throw new Error(`the code of plugin "${plugin.name}" is missing`);
                }
                return swapField(plugin, 'scriptRef', 'script', code);
            }),
        };
    }

    /** Names of plugins that `next` would leave without code. */
    function losses(prev, next) {
        if (!Array.isArray(next?.plugins)) return [];
        const hadCode = new Set((Array.isArray(prev?.plugins) ? prev.plugins : [])
            .filter((plugin) => plugin?.script || plugin?.scriptRef).map((plugin) => plugin.name));
        return next.plugins.filter((plugin) => {
            if (!plugin || typeof plugin !== 'object') return false;
            if (typeof plugin.script === 'string' && plugin.script) return false;
            if (plugin.scriptRef !== undefined) return !isRef(plugin.scriptRef) || !has(plugin.scriptRef.sha256);
            return hadCode.has(plugin.name);
        }).map((plugin) => String(plugin.name));
    }

    /** Deletes old rows `db` does not refer to. */
    function prune(db) {
        const used = new Set((Array.isArray(db?.plugins) ? db.plugins : []).map((plugin) => plugin?.scriptRef?.sha256));
        for (const key of kvList(PREFIX)) {
            if (used.has(key.slice(PREFIX.length))) continue;
            if (now() - (kvGetUpdatedAt(key) ?? 0) > KEEP_UNUSED_MS) kvDel(key);
        }
    }

    return { put, get, has, strip, hydrate, losses, prune };
}

module.exports = { createPluginCodeStore, PLUGIN_CODE_PREFIX: PREFIX };
