'use strict';

// Loading database.bin again without sending it whole. The encoded database is
// cut into content-defined pieces, so an edit changes only the pieces around
// it. The client keeps its last copy with the hash of every piece, sends those
// hashes, and gets back the list of pieces plus the data of the ones it lacks.
//
// Request body:  the client's piece hashes, HASH_BYTES each.
// Response body: u32 count (little endian), then per piece its hash
//                (HASH_BYTES), u32 length and u8 included, then the data of
//                the included pieces in order.
// Client counterpart: src/ts/storage/dbCopy.ts

const { cdcSplit } = require('./chunkStore.cjs');

const HASH_BYTES = 16;
const ENTRY_BYTES = HASH_BYTES + 5;
// About 80 KB a piece: the lists stay near 10 KB each way for a 50 MB
// database, and a small edit costs one piece.
const PIECE_SIZES = { minSize: 16 * 1024, maxSize: 256 * 1024, mask: 0xffff };

function encodeDbSync(value, knownHashes) {
    const known = new Set();
    if (knownHashes) {
        for (let i = 0; i + HASH_BYTES <= knownHashes.length; i += HASH_BYTES) {
            known.add(knownHashes.toString('hex', i, i + HASH_BYTES));
        }
    }
    const pieces = cdcSplit(value, PIECE_SIZES);
    const head = Buffer.alloc(4 + pieces.length * ENTRY_BYTES);
    head.writeUInt32LE(pieces.length, 0);
    const parts = [head];
    pieces.forEach(({ hash, data }, index) => {
        const id = hash.slice(0, HASH_BYTES * 2);
        const included = !known.has(id);
        const at = 4 + index * ENTRY_BYTES;
        head.write(id, at, 'hex');
        head.writeUInt32LE(data.length, at + HASH_BYTES);
        head[at + HASH_BYTES + 4] = included ? 1 : 0;
        if (included) parts.push(data);
    });
    return Buffer.concat(parts);
}

module.exports = { encodeDbSync, HASH_BYTES };
