import assert from 'node:assert/strict';
import memoryEtcd from '../../helpers/memoryEtcd.js';

let etcdSegmentStore;

describe('canonical command admission', () => {
    before(async () => {
        ({ etcdSegmentStore } = await import('../../../src/application/segmentState/index.js'));
    });

    it('freezes the first translation and rejects reuse with a different durable input', async () => {
        const etcd = memoryEtcd();
        const request = { targetId: 'oven/phase', commandId: 'producer-001', payload: { end: 123 } };
        const store = etcdSegmentStore(etcd.call);
        const first = await store.prepareCommand(request, () => { return { command: { expectedRevision: 3 } }; });
        const reopened = etcdSegmentStore(etcd.call);
        assert.deepEqual(await reopened.prepareCommand(request, () => { assert.fail('retry recalculated'); }), first);
        assert.deepEqual(await reopened.readPreparedCommand(request), first);
        await assert.rejects(reopened.readPreparedCommand({ ...request, payload: { end: 124 } }), { code: 'COMMAND_ID_REUSED' });
    });

    it('returns only the durable winner when two workers prepare the same input together', async () => {
        const store = etcdSegmentStore(memoryEtcd().call);
        const request = { targetId: 'oven/phase', commandId: 'same' };
        const results = await Promise.all([1, 2].map(position => {
            return store.prepareCommand(request, () => { return { position }; });
        }));
        assert.deepEqual(results[0], results[1]);
    });
});
