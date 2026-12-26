import { createHash } from 'node:crypto';

function requireProof(valid, code = 'BOOTSTRAP_INVALID') {
    if (!valid) { throw Object.assign(new Error('Unverified online stream'), { code }); }
}

// These are trusted lower bounds for every configured source, never delivery acknowledgements.
export function validateBootstrap(profile, checkpoint) {
    const { stream, items, createdAtMs, bootstrap } = checkpoint;
    requireProof(bootstrap === 'stream' && profile.stream === stream && !('directory' in checkpoint) &&
        Number.isSafeInteger(createdAtMs) && createdAtMs > 0 && createdAtMs <= Date.now());
    const count = profile.sources.length;
    requireProof(count > 0 && items && !Array.isArray(items) && Object.keys(items).length === count);
    const offsets = new Set();
    for (const { sourceId, incarnation } of profile.sources) {
        requireProof(Object.hasOwn(items, sourceId));
        const row = items[sourceId];
        requireProof(/^[a-z0-9-]+$/u.test(sourceId) && row && row.incarnation === incarnation);
        requireProof([row.position, row.offset].every(value => { return Number.isSafeInteger(value) && value >= 0; }) &&
            typeof row.revision === 'string' && /^[1-9][0-9]{0,19}$/u.test(row.revision) &&
            typeof row.worker === 'string' && row.worker.length > 0 && row.worker.length <= 240 &&
            typeof row.receiptsSha256 === 'string' && /^[a-f0-9]{64}$/u.test(row.receiptsSha256));
        offsets.add(row.offset);
    }
    requireProof(offsets.size === count);
}

function verifyBoundary(db, expected) {
    const row = db.prepare('SELECT offset,position,delivered,revision,worker FROM online_head CROSS JOIN metric_head CROSS JOIN online_owner').get();
    requireProof(row && row.offset === expected.offset && row.position === expected.position &&
        row.revision === expected.revision && row.worker === expected.worker && row.delivered === null, 'BOOTSTRAP_HEAD');
    const hash = createHash('sha256');
    for (const { digest } of db.prepare('SELECT digest FROM metric_batches ORDER BY first').iterate()) {
        hash.update(digest, 'ascii');
    }
    requireProof(hash.digest('hex') === expected.receiptsSha256, 'BOOTSTRAP_RECEIPTS');
}

// Stop at each approved offset inside the signed page. Do not compare an
// earlier head with the state after applying the rest of that page.
export function streamProof(sources, checkpoint, replica) {
    const pending = new Map(sources.map(({ sourceId, incarnation, db }) => {
        const row = checkpoint.items[sourceId];
        return [row.offset, { row, db, target: `${sourceId}/${incarnation}` }];
    }));
    requireProof(replica.cursor() === null && pending.size > 0 && pending.size === sources.length);
    return {
        async apply(entries, pause) {
            let start = 0;
            for (const [i, { offset, entry }] of entries.entries()) {
                const boundary = pending.get(offset);
                if (boundary) {
                    requireProof(entry.targetId === boundary.target, 'BOOTSTRAP_TARGET');
                    // eslint-disable-next-line no-await-in-loop -- verify before advancing this source
                    await replica.restore(entries.slice(start, i + 1), pause);
                    verifyBoundary(boundary.db, boundary.row);
                    pending.delete(offset);
                    start = i + 1;
                }
            }
            if (start < entries.length) { await replica.restore(entries.slice(start), pause); }
        },
        complete() { requireProof(!pending.size, 'BOOTSTRAP_GAP'); }
    };
}
