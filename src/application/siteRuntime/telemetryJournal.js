import { committer } from './measurementCommit.js';
import orderedStream from '../../infrastructure/messaging/rabbitmq/orderedStream.js';
import measurementRecovery from './measurementRecovery.js';
import telemetryIntervals from './telemetryIntervals.js';
import { recoverStandby } from './telemetryStandby.js';
import { telemetryReplica } from './telemetryReplica.js';

function requireValid(condition) {
    if (!condition) { throw new Error('Invalid telemetry journal'); }
}

function operations(session, replica, acceptsTopic, failed) {
    async function claim(targetId, signer, owner) {
        replica.index(targetId);
        const { result } = await session.submit(signer, { type: 'claim', targetId, owner });
        requireValid(result === 'OWNED');
    }
    const commitInterval = committer(session);
    async function writer({ sourceId, incarnation, signer, clock, owner, valid }) {
        const targetId = `${sourceId}/${incarnation}`;
        const index = replica.index(targetId);
        await session.barrier(targetId);
        async function commit(batch) {
            if (owner) { valid(); }
            await commitInterval(batch, signer, owner);
        }
        const current = telemetryIntervals({ acceptsTopic, sourceId, incarnation, commit, failed, clock, previousLast: index.cursor() });
        return { ...current, anchor: replica.anchor(targetId) };
    }
    async function next(targetId) {
        await session.barrier(targetId);
        return replica.index(targetId).next();
    }
    async function confirm(targetId, signer, receipt) {
        const { result } = await session.submit(signer, { type: 'confirm', targetId, receipt });
        requireValid(result === 'CONFIRMED');
    }
    async function replay(targetId, after) {
        replica.index(targetId);
        await session.barrier(targetId);
        return replica.replay(targetId, after);
    }
    async function observations(targetId) {
        const { before, range } = replica.index(targetId);
        await session.barrier(targetId);
        return { before, range };
    }
    function retained(id) {
        const { before, range, cursor } = replica.index(id);
        return { before, range, cursor, following(after) { return replica.replay(id, after); } };
    }
    return { claim, anchor: replica.anchor, commitInterval, writer, next, confirm, replay, observations, retained };
}

export default async function telemetryJournal({ connection, stream, sources, trusted, reader, failed, changed,
    acceptsTopic, bounded = false, memory = false, onStandby }) {
    if (typeof acceptsTopic !== 'function') { throw new TypeError('Missing telemetry topic policy'); }
    const replica = telemetryReplica(stream, sources);
    if (bounded && memory) {
        const report = await recoverStandby(connection, { stream, sources, replica, trusted, memory });
        onStandby?.(report);
    } else if (bounded) { await measurementRecovery(connection, { stream, replica, trusted }); }
    const session = await orderedStream({ connection, stream, replica, reader, trusted, failed, changed, timeout: 30000 });
    return operations(session, replica, acceptsTopic, failed);
}
