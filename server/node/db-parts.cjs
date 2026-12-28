// Only the negotiated sync response is projected. dbCache, patch paths,
// broadcasts, backups and disk always have ordinary values.
const { createHash } = require('node:crypto');
const { calculateHash } = require('./utils.cjs');

const fields = {
    modules: ['lorebook', 'regex', 'trigger', 'cjs', 'backgroundEmbedding', 'customModuleToggle'],
};

function reference(value) {
    const json = JSON.stringify(value);
    return {
        __risuPart: createHash('sha256').update(json).digest('hex'),
        hash: calculateHash(value),
    };
}

// dbCache owners are immutable across revisions (clonePatchSnapshot).
const projections = new WeakMap();
function project(kind, owner) {
    if (!owner || typeof owner !== 'object') return owner;
    if (projections.has(owner)) return projections.get(owner);
    const view = { ...owner };
    for (const key of fields[kind]) {
        const value = owner[key];
        if (!(typeof value === 'string' && value.length || Array.isArray(value) && value.length)) continue;
        // The boot migration must still see older or malformed books.
        if (key === 'lorebook' && (!Array.isArray(value) || value.some(entry => !(entry?.bookVersion >= 2)))) continue;
        view[key] = reference(value);
    }
    projections.set(owner, view);
    return view;
}

function projectDatabase(db) {
    const view = { ...db };
    for (const kind of Object.keys(fields)) {
        if (Array.isArray(db[kind])) view[kind] = db[kind].map(owner => project(kind, owner));
    }
    return view;
}

// Resolve by content, never array position. A changed or deleted body gives
// a conflict, even if the same id was reused or the server restarted.
function readParts(db, keys) {
    const wanted = new Set(keys);
    const result = {};
    for (const kind of Object.keys(fields)) {
        for (const owner of db[kind] ?? []) {
            const view = project(kind, owner);
            for (const key of fields[kind]) {
                const digest = view?.[key]?.__risuPart;
                if (wanted.delete(digest)) result[digest] = owner[key];
            }
        }
    }
    return wanted.size ? null : result;
}

function hasParts(db) {
    return Object.keys(fields).some(kind => Array.isArray(db[kind]) && db[kind].some(owner =>
        owner && (owner.__risuPart !== undefined || fields[kind].some(key => owner[key]?.__risuPart !== undefined))));
}

module.exports = { projectDatabase, readParts, hasParts };
