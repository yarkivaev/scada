import assert from 'node:assert/strict';
import compactStreamSnapshots from '../../../src/application/segmentState/compactStreamSnapshots.js';

const task = { machineId: 'kiln', source: 'amqp-classify', runId: 'live' };
const identity = { targetId: 'kiln/worker', task, generation: 4, sessionId: 'current-worker' };
const checkpoint = {
    kind: 'rabbitmq-stream-recovery-v1', generation: 4, rulesVersion: 'rules-1', warmupStart: 1000, watermark: 2000,
    sources: [{ sourceId: 'north', incarnation: 'stream-a', replayOffset: '7', replayEventId: 'point-7',
        nextOffset: '11', lastAppliedEventId: 'point-10' }]
};
const command = { targetId: 'kiln/phase', commandId: 'compact-4-1', expectedRevision: 7, checkpoint,
    segments: [{ segmentId: 'existing-id', expectedRevision: 2, start: 500, end: 2000, state: 'on' }] };
const fence = { key: '/state/worker/owner', value: Buffer.from('epoch').toString('base64') };

function fixture() {
    const calls = [];
    const compact = compactStreamSnapshots({ targetId: 'kiln/phase', workerTargetId: 'kiln/worker',
        workers: { activeFence(input) {
            calls.push(['fence', input.sessionId]);
            if (input.sessionId !== identity.sessionId) { throw Object.assign(new Error('Expired'), { code: 'STALE_OWNERSHIP' }); }
            return fence;
        } },
        snapshot(id) { return { id, revision: 7 }; },
        commit(changes, options) {
            calls.push(['commit', changes.segments[0].segmentId, changes.checkpoint]);
            assert.deepEqual(options, { processing: fence });
            return { position: 8 };
        }
    });
    return { compact, calls };
}

describe('compact Stream snapshots', function () {
    it('sends the existing segment UUID and new positions in one fenced command', async function () {
        const { compact, calls } = fixture();
        assert.deepEqual(await compact.load(identity), { id: 'kiln/phase', revision: 7 });
        assert.deepEqual(await compact.commit(identity, command), { position: 8 });
        assert.deepEqual(calls, [
            ['fence', identity.sessionId], ['fence', identity.sessionId], ['commit', 'existing-id', checkpoint]
        ]);
    });

    it('requires active ownership and verifiable replay positions', async function () {
        const { compact, calls } = fixture();
        const unanchored = { ...checkpoint.sources[0] };
        delete unanchored.replayEventId;
        await assert.rejects(compact.commit({ ...identity, sessionId: 'old-worker' }, command), { code: 'STALE_OWNERSHIP' });
        await assert.rejects(compact.commit(identity, { ...command, checkpoint: { ...checkpoint, generation: 3 } }),
            { code: 'INVALID_STREAM_RECOVERY' });
        await assert.rejects(compact.commit(identity, { ...command, checkpoint: { ...checkpoint, sources: [unanchored] } }),
            { code: 'INVALID_STREAM_RECOVERY' });
        assert.ok(calls.every(([type]) => { return type === 'fence'; }));
    });
});
