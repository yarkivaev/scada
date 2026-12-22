import { jsonDigest } from '../../infrastructure/replication/canonicalJSON.js';

function page(targetId, rows, previous) {
    const digest = jsonDigest({ targetId, rows, previous });
    return { type: 'restore', id: `restore:${digest}`, targetId, previous, digest, rows };
}

// Migration pages belong to an unpublished target. Restore old journal
// positions and UUIDs verbatim without replaying old external side effects.
function partition(targetId, records) {
    const pages = [];
    let rows = [];
    let size = 0;
    function flush() {
        pages.push(page(targetId, rows, pages.at(-1)?.digest ?? null));
        rows = [];
        size = 0;
    }
    for (const row of records) {
        const bytes = Buffer.byteLength(JSON.stringify(row)) + 1;
        if (bytes > 512 * 1024) { throw new Error('Oversized restore record'); }
        if (size && size + bytes > 192 * 1024) { flush(); }
        rows.push(row);
        size += bytes;
    }
    if (rows.length) { flush(); }
    return pages;
}

export function restorePages(targetId, records, head) {
    const pages = partition(targetId, records);
    const digest = pages.at(-1)?.digest;
    if (!digest) { throw new Error('Empty restore'); }
    return { pages, publish: { type: 'publish', targetId, digest, head } };
}

const kinds = new Set(['event', 'receipt', 'prepared', 'segment', 'annotation', 'field']);
function valid([kind, id, row], targetId) {
    if (!kinds.has(kind) || !id || !row) { return false; }
    if (kind === 'event') { return row.targetId === targetId && row.position === id; }
    if (kind === 'segment') { return row.segmentId === id; }
    if (kind === 'annotation') { return row.annotationId === id; }
    return typeof id === 'string';
}

export function restore(tx, message, current) {
    const { targetId, previous, rows, digest } = message;
    if (current.live || tx.revision(targetId)) { return 'SEALED'; }
    if ((current.digest ?? null) !== previous || !Array.isArray(rows) || !rows.length ||
        digest !== page(targetId, rows, previous).digest || rows.some(row => { return !valid(row, targetId); })) {
        return 'INVALID_SNAPSHOT';
    }
    tx.restore(rows);
    tx.control({ ...current, digest });
    return 'RESTORED';
}

export function publish(tx, message, current) {
    if (current.live) { return 'INVALID_GENERATION'; }
    if (current.digest) {
        if (message.digest !== current.digest || !Number.isSafeInteger(message.head?.revision) ||
            message.head.revision < 1 || !tx.complete(message.head)) { return 'INVALID_SNAPSHOT'; }
    } else if (!tx.revision(message.targetId) || message.head || message.digest) { return 'INVALID_GENERATION'; }
    tx.control({ ...current, live: true });
    return 'PUBLISHED';
}
