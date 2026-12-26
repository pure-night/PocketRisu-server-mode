'use strict';

const crypto = require('crypto');

const md5 = (data) => crypto.createHash('md5').update(data).digest('hex');

// ETag of a database object, made of one digest per top-level branch. A digest
// is kept as long as its branch object lives: a save replaces the branches it
// changes and shares the rest with the previous revision (cached databases are
// never edited in place), so only the changed ones are encoded again.
function createDatabaseEtag(encode) {
    const digests = new WeakMap();

    function branchDigest(value) {
        if (value === null || typeof value !== 'object') return md5(encode(value));
        let digest = digests.get(value);
        if (!digest) {
            digest = md5(encode(value));
            digests.set(value, digest);
        }
        return digest;
    }

    return function databaseEtag(database) {
        if (database === null || typeof database !== 'object' || Array.isArray(database)) return md5(encode(database));
        const hash = crypto.createHash('md5');
        for (const key of Object.keys(database)) {
            hash.update(`${JSON.stringify(key)}:${branchDigest(database[key])}\n`);
        }
        return hash.digest('hex');
    };
}

module.exports = { createDatabaseEtag };
