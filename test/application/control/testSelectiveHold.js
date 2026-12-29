import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import placement from '../../../src/application/control/assignmentHold.js';
import executionSnapshot from '../../../src/application/control/executionSnapshot.js';
import schedule from '../../../src/application/control/schedule.js';

const catalog = { version: 'catalog', nodes: [{ id: 'alpha', capacity: 4 }, { id: 'beta', capacity: 4 }],
    tasks: [{ taskId: 'idle', copies: 2, eligibleNodes: ['alpha', 'beta'], spec: { adapter: 'poll' } },
        { taskId: 'working', pinnedNode: 'alpha', spec: { adapter: 'local' } }] };
const slot = { taskId: 'idle', generation: 1, state: 'running', health: 'unknown',
    lastRead: null, lastAccept: null, lastDelivery: null, reason: null };
const report = { nodeId: 'alpha', bootId: 'boot', receivedAt: 1000, appliedGeneration: 1, tasks: [slot] };
const before = schedule(catalog, [report], {}, { now: 1000 });
const hold = { node: 'alpha', bootId: 'boot', generation: 1, controlEpoch: 'initial', catalogVersion: 'catalog',
    start: 1000, until: 61000, keep: 'idle', selectiveDigest: createHash('sha256').update(
        JSON.stringify(['retain-idle-v1', before.alpha, 'idle', 'alpha', 'boot', 1000, 61000])).digest('hex') };

describe('bounded maintenance with one fixed idle owner', () => {
    it('retains execution identity, survives election and returns the working task after expiry', () => {
        const held = placement(catalog, [report], before, { now: 1000, hold });
        assert.deepEqual(held.alpha.assignments, before.alpha.assignments.filter(row => { return row.taskId === 'idle'; }));
        assert.equal(held.alpha.generation, 2);
        assert.equal(held.alpha.holdUntil, 61000);
        const original = executionSnapshot(before.alpha, null, []);
        const paused = executionSnapshot(held.alpha, original, []);
        assert.equal(paused.executionGenerations.idle, original.executionGenerations.idle);
        assert.deepEqual(placement(catalog, [], held, { now: 1500 }).alpha, held.alpha);
        const next = placement(catalog, [{ ...report, receivedAt: 62000 }], held, { now: 62000 });
        assert.equal(next.alpha.holdUntil, undefined);
        assert.equal(next.alpha.generation, 3);
        assert.equal(next.alpha.assignments.length, 2);
        assert.equal(executionSnapshot(next.alpha, paused, []).executionGenerations.idle, original.executionGenerations.idle);
    });

    it('never falls back to a full hold on an ambiguous, stale or modified selective request', () => {
        const digest = createHash('sha256').update(JSON.stringify(before.alpha)).digest('hex');
        for (const delta of [{ digest }, { keep: 'working' }, { until: 63000 }, { keep: undefined }, { selectiveDigest: undefined }]) {
            assert.deepEqual(placement(catalog, [report], before, { now: 1000, hold: { ...hold, ...delta } }), before);
        }
        for (const delta of [{ lastRead: 1000 }, { lastAccept: 900 }, { lastDelivery: 850 }, { state: 'failed' },
            { generation: 2 }, { health: 'running' }, { reason: 'bad' }]) {
            const reports = [{ ...report, tasks: [{ ...slot, ...delta }] }];
            assert.deepEqual(placement(catalog, reports, before, { now: 1000, hold }), before);
        }
    });
});
