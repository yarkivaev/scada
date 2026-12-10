import assert from 'node:assert/strict';
import memoryEtcd from '../../helpers/memoryEtcd.js';
import { etcdSegmentStore } from '../../../src/application/segmentState/index.js';

let lateObservationDispatch;
const input = { eventId: 'sample', channel: 'channel', timeMs: 5000, value: 0.2 };

describe('late Supervisor observations', () => {
    before(async () => {
        ({ default: lateObservationDispatch } = await import('../../../src/application/segmentState/lateObservationDispatch.js'));
    });

    it('reuses the exact durable historical request if recording the PostgreSQL handoff fails', async () => {
        const store = etcdSegmentStore(memoryEtcd().call);
        let revision = 8;
        const routed = [];
        const source = {
            async pending() { return [input]; },
            async delivered() {
                if (revision === 8) { throw new Error('PostgreSQL connection lost'); }
            }
        };
        const options = { taskId: 'machine', targetId: 'machine/phase', rulesVersion: 'v1', store, source,
            contextFor() { return { range: { start: 4000, end: 6000 }, requiredContext: { start: 3000, end: 7000 } }; },
            async route(request) { routed.push(request); return { route: 'central' }; },
            async readTarget() { return { revision }; }
        };
        await assert.rejects(lateObservationDispatch(options)(), /connection lost/u);
        revision = 9;
        assert.equal(await lateObservationDispatch(options)(), 1);
        assert.deepEqual(routed[0], routed[1]);
        assert.equal(routed[1].requiredPosition, 8);
        assert.deepEqual(routed[1].input.payload, { kind: 'classifier-late-observation', taskId: 'machine', ...input });
    });

    it('preserves the deferred source row until a historical job is durably accepted for central', async () => {
        const source = { async pending() { return [input]; }, async delivered() { assert.fail('source row was marked'); } };
        const options = { taskId: 'machine', targetId: 'machine/phase', rulesVersion: 'v1', source,
            store: etcdSegmentStore(memoryEtcd().call),
            contextFor() { return { range: { start: 4000, end: 6000 }, requiredContext: { start: 3000, end: 7000 } }; },
            async readTarget() { return { revision: 2 }; }, async route() { return { route: 'local' }; }
        };
        await assert.rejects(lateObservationDispatch(options)(), { code: 'HISTORICAL_ROUTE_MISMATCH' });
    });
});
