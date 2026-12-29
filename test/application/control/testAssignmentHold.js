import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import placement from '../../../src/application/control/assignmentHold.js';
import schedule from '../../../src/application/control/schedule.js';

const catalog = { version: 'one', nodes: [{ id: 'alpha', capacity: 10 }, { id: 'beta', capacity: 10 }],
    tasks: [{ taskId: 'wire', pinnedNode: 'alpha', spec: { adapter: 'serial' } },
        { taskId: 'shared', copies: 1, preference: ['alpha'], spec: { adapter: 'sample' } }] };
const reports = [{ nodeId: 'alpha', bootId: 'boot', receivedAt: 1000, appliedGeneration: 1 }];
const before = schedule(catalog, reports, {}, { now: 1000 });
const hold = { node: 'alpha', bootId: 'boot', generation: 1, controlEpoch: 'initial', catalogVersion: 'one',
    start: 1000, until: 61000, digest: createHash('sha256').update(JSON.stringify(before.alpha)).digest('hex') };
const peers = [...reports, { nodeId: 'beta', receivedAt: 1000 }];

describe('bounded maintenance of an existing collector', () => {
    it('does not displace pins, keeps failover eligible and survives leader replacement without a request', () => {
        const held = placement(catalog, peers, before, { now: 1000, hold });
        assert.deepEqual(held.alpha, { generation: 2, catalogVersion: 'one', controlEpoch: 'initial', assignments: [], holdUntil: 61000 });
        assert.deepEqual(held.beta.assignments.map(({ taskId }) => { return taskId; }), ['shared']);
        assert.deepEqual(placement(catalog, peers, held, { now: 2000 }).alpha, held.alpha);
        const replay = { ...hold, until: 121000, generation: 2 };
        assert.deepEqual(placement(catalog, peers, held, { now: 3000, hold: replay }).alpha, held.alpha);
    });
    it('restores from the catalog on expiry, including after lost connectivity', () => {
        const held = placement(catalog, reports, before, { now: 1000, hold });
        const offline = placement(catalog, [], held, { now: 61000 });
        assert.deepEqual(offline.alpha, held.alpha);
        const result = placement(catalog, [{ ...reports[0], receivedAt: 67000 }], offline, { now: 67000 });
        assert.equal(result.alpha.generation, 3);
        assert.equal(result.alpha.holdUntil, undefined);
        assert.equal(result.alpha.assignments.length, 2);
    });
    it('ignores stale or unbound requests', () => {
        for (const change of [{ node: 'beta' }, { bootId: 'other' }, { generation: 2 }, { digest: 'invalid' },
            { start: 2000 }, { start: -20000 }, { until: 3000 }, { until: 200000 }, { controlEpoch: 'old' }, { catalogVersion: 'two' }]) {
            const result = placement(catalog, reports, before, { now: 1000, hold: { ...hold, ...change } });
            assert.deepEqual(result, before);
        }
    });
});
