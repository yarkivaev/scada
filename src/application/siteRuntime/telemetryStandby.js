import { streamProof, validateBootstrap } from './telemetryBootstrap.js';
import { telemetryReceipt } from '../../infrastructure/sync/telemetryBatch.js';
import measurementRecovery from './measurementRecovery.js';
import { unpack } from './measurementCommit.js';

function ensure(ok, code = 'CHECKPOINT_INVALID') {
    if (!ok) { throw Object.assign(new Error('Unusable standby index'), { code }); }
}

// Every source has a different last signed entry. Confirm all offsets
// before allowing replay clients or the Control lease loop to start.
export function checkpointProof(sources) {
    const anchors = new Map();
    for (const { db, sourceId, incarnation } of sources) {
        const row = db.prepare('SELECT offset,position,revision,worker FROM online_head CROSS JOIN metric_head CROSS JOIN online_owner').get();
        const { digest } = db.prepare('SELECT digest FROM metric_batches WHERE last=?').get(row.position);
        anchors.set(row.offset, { ...row, digest, targetId: `${sourceId}/${incarnation}` });
    }
    ensure(anchors.size === sources.length);
    return {
        verify(entries, receipt) {
            for (const { offset, entry, role } of entries) {
                const saved = anchors.get(offset);
                if (saved) {
                    ensure(saved.targetId === entry.targetId);
                    if (role === 'collector') {
                        ensure(entry.owner?.revision === saved.revision && entry.owner.worker === saved.worker, 'CHECKPOINT_OWNER');
                        ensure(entry.type === 'claim' || (entry.type === 'interval' &&
                            receipt(entry).digest === saved.digest), 'CHECKPOINT_DIGEST');
                    } else { ensure(role === 'reader' && entry.type === 'barrier'); }
                    anchors.delete(offset);
                }
            }
        },
        complete() { ensure(anchors.size === 0, 'CHECKPOINT_GAP'); }
    };
}

// A one-off cursor at 'first' gives the actual retention floor. The
// subsequent signed replay must still prove each requested boundary.
async function firstOffset(connection, stream) {
    const channel = await connection.createChannel();
    try {
        await channel.prefetch(1);
        const first = await new Promise((resolve, reject) => {
            const timer = setTimeout(() => { reject(new Error('Empty measurement stream')); }, 10000);
            function finish(message) {
                clearTimeout(timer);
                resolve(message?.properties?.headers?.['x-stream-offset']);
            }
            channel.on('error', () => { finish(null); });
            channel.once('close', () => { finish(null); });
            channel.consume(stream, finish, { arguments: { 'x-stream-offset': 'first' } }).catch(reject);
        });
        ensure(Number.isSafeInteger(first) && first >= 0, 'CHECKPOINT_GAP');
        return first;
    } finally { await channel.close(); }
}

export async function recoverStandby(connection, { stream, sources, replica, trusted, memory }) {
    const fresh = memory?.bootstrap === 'stream';
    if (fresh) { validateBootstrap({ stream, sources }, memory); }
    const proof = fresh ? streamProof(sources, memory, replica) : checkpointProof(sources);
    const required = fresh ? 0 : replica.cursor();
    const oldest = await firstOffset(connection, stream);
    ensure(oldest <= required, 'CHECKPOINT_GAP');
    const meter = { entries: 0, started: Date.now() };
    const checked = {
        cursor: replica.cursor,
        async restore(entries, pause) {
            if (fresh) { await proof.apply(entries, pause); }
            else {
                proof.verify(entries, entry => { return telemetryReceipt(unpack(entry)); });
                await replica.restore(entries, pause);
            }
            meter.entries += entries.length;
        }
    };
    await measurementRecovery(connection, { stream, replica: checked, trusted, memory: true });
    proof.complete();
    const report = { oldest, required, entries: meter.entries, elapsedMs: Date.now() - meter.started, offset: replica.cursor() };
    return report;
}
