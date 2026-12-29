// Only the negotiated sync response is projected. dbCache, patch paths,
// broadcasts, backups and disk always have ordinary values.
const { createHash } = require('node:crypto');
const { calculateHash } = require('./utils.cjs');

const fields = {
    characters: [
        'desc', 'globalLore', 'customscript', 'triggerscript', 'firstMessage', 'alternateGreetings',
        'notes', 'exampleMessage', 'creatorNotes', 'systemPrompt', 'postHistoryInstructions',
        'personality', 'scenario', 'replaceGlobalNote', 'backgroundHTML', 'backgroundCSS',
        'additionalText', 'virtualscript', 'defaultVariables', 'customModuleToggle',
    ],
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
        if (kind === 'characters' && typeof value === 'string' && value.length < 256) continue;
        // The boot migration must still see older or malformed books.
        if (key === 'lorebook' && (!Array.isArray(value) || value.some(entry => !(entry?.bookVersion >= 2)))) continue;
        view[key] = reference(value);
    }
    projections.set(owner, view);
    return view;
}

// A patch clones the whole touched list. Remember where the last sync
// found a value so opening one card need not hash every cloned card.
const locations = new Map();
function projectDatabase(db) {
    locations.clear();
    const view = { ...db };
    for (const kind of Object.keys(fields)) {
        if (!Array.isArray(db[kind])) continue;
        view[kind] = db[kind].map((owner, index) => {
            const row = project(kind, owner);
            for (const key of fields[kind]) {
                const digest = row?.[key]?.__risuPart;
                if (digest) locations.set(digest, { kind, index, key });
            }
            return row;
        });
    }
    return view;
}

// Resolve by content, never array position. A changed or deleted body gives
// a conflict, even if the same id was reused or the server restarted.
function readParts(db, keys) {
    const wanted = new Set(keys);
    const result = {};
    for (const digest of wanted) {
        const location = locations.get(digest);
        if (!location) continue;
        const { kind, index, key } = location;
        const owner = db[kind]?.[index];
        if (project(kind, owner)?.[key]?.__risuPart === digest) {
            result[digest] = owner[key];
            wanted.delete(digest);
        }
    }
    if (!wanted.size) return result;
    // Reordered since sync, or this process just restarted.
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

// Also reject a list-only replacement which dropped the references themselves.
// Clearing a body uses an explicit empty value. Deleting an owner is allowed.
// A missing field is a real deletion when the patch removes exactly that field,
// or when the writer always holds whole records (the core, for its plugins).
function incomplete(db, previous, { patch, wholeRecords = false } = {}) {
    const removed = new Set(patch?.filter(op => op?.op === 'remove').map(op => op.path));
    for (const kind of Object.keys(fields)) {
        const list = db[kind];
        if (list === previous?.[kind]) continue;
        if (!Array.isArray(list)) {
            if (previous?.[kind]?.length) return true;
            continue;
        }
        const id = kind === 'characters' ? 'chaId' : 'id';
        const before = new Map((previous?.[kind] ?? []).map(row => [row?.[id], row]));
        for (const [index, row] of list.entries()) {
            if (!row || typeof row !== 'object' || Array.isArray(row)) return true;
            if (row.__risuPart !== undefined || row._stub === true || row._placeholder === true) return true;
            const old = row[id] && before.get(row[id]);
            for (const key of fields[kind]) {
                if (row[key]?.__risuPart !== undefined) return true;
                const prior = old?.[key];
                if (!prior?.length) continue;
                if (row[key] === undefined && (wholeRecords || removed.has(`/${kind}/${index}/${key}`))) continue;
                // characterFormatUpdate migrates this field to the chat note.
                if (key === 'postHistoryInstructions' && row[key] === null) continue;
                const wrongType = Array.isArray(prior) ? !Array.isArray(row[key]) : typeof row[key] !== 'string';
                if (wrongType && project(kind, old)[key]?.__risuPart) return true;
            }
        }
    }
    return false;
}

module.exports = { projectDatabase, readParts, incomplete };
