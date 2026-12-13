import assert from 'node:assert/strict';
import { segmentAuthority, etcdSegmentStore } from '../../../src/application/segmentState/index.js';
import memoryEtcd from '../../helpers/memoryEtcd.js';

describe('target writer recovery', () => {
    let targetWriter;
    const targetId = 'kiln/phase';
    before(async () => {
        ({ default: targetWriter } = await import('../../../src/application/segmentState/targetLeadership.js'));
    });

    it('offers a writer only after recovery and serves the committed checkpoint to a replacement', async () => {
        const store = etcdSegmentStore(memoryEtcd().call);
        const authority = segmentAuthority(store);
        const first = targetWriter({ store, targetId, async recover() {} });
        await first.refresh();
        await authority.commit({ targetId, commandId: 'progress', expectedRevision: 0, checkpoint: { source: 17 } },
            { writer: first.token() });
        await first.stop();
        let release;
        const wait = new Promise(resolve => { release = resolve; });
        const second = targetWriter({ store, targetId, async recover(state) {
            assert.deepEqual(state, { revision: 1, checkpoint: { source: 17 } });
            await wait;
        } });
        const refreshing = second.refresh();
        assert.equal(second.token(), null);
        release();
        await refreshing;
        assert.ok(second.token());
        await second.stop();
    });

    it('withdraws the token when quorum rejects renewal and releases a failed candidate', async () => {
        const etcd = memoryEtcd();
        const store = etcdSegmentStore(etcd.call);
        const failed = targetWriter({ store, targetId, async recover() { throw new Error('input is missing'); } });
        await assert.rejects(failed.refresh(), /input is missing/u);
        assert.equal(failed.token(), null);
        const ready = targetWriter({ store, targetId, async recover() {} });
        await ready.refresh();
        etcd.revoke(ready.token().lease);
        await ready.refresh();
        assert.equal(ready.token(), null);
        await ready.stop();
    });

    it('retries bounded recovery with a new cancellation signal', async () => {
        const store = etcdSegmentStore(memoryEtcd().call);
        let first = true;
        const writer = targetWriter({ store, targetId, recoveryTimeoutMs: 10, recover(_state, { signal }) {
            assert.equal(signal.aborted, false);
            if (first) {
                first = false;
                return new Promise(resolve => { signal.addEventListener('abort', resolve, { once: true }); });
            }
            return undefined;
        } });
        await assert.rejects(writer.refresh(), /Target state recovery/u);
        assert.equal(writer.token(), null);
        await writer.refresh();
        assert.ok(writer.token());
        await writer.stop();
    });
});
