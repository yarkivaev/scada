import assert from 'node:assert/strict';
import controlPlaneConfiguration from '../../../src/application/deploy/controlPlaneConfiguration.js';

function project(etcd, voter = true) {
    return controlPlaneConfiguration({ version: 1, writerEpoch: 1, defaultCopies: 1,
        nodes: [{ id: 'north', capacity: 1, address: 'north.invalid', voter, etcd }] }, [], {});
}

describe('per-voter etcd budget', () => {
    it('keeps runtime overrides optional and scoped to the member', () => {
        const etcd = { goMemoryLimitMiB: 224, goMaxProcs: 2, snapshotCount: 4000,
            resources: { requests: { cpu: '100m', memory: '64Mi' }, limits: { cpu: '1', memory: '384Mi' } } };
        assert.deepEqual(project(etcd).nodes[0].etcd, etcd);
        assert.equal(project().nodes[0].etcd, undefined);
        assert.throws(() => { project(etcd, false); }, /etcd/u);
    });
    it('rejects malformed runtime settings before rendering', () => {
        for (const invalid of [null, [], 'bad', { goMemoryLimitMiB: '1MiB' }, { goMaxProcs: -1 },
            { snapshotCount: 0 }, { goMaxProcs: 1.5 }, { resources: { limits: [] } }, { unsafe: true }]) {
            assert.throws(() => { project(invalid); }, TypeError);
        }
    });
});
