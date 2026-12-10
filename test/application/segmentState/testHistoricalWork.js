import assert from 'node:assert/strict';
import historicalJobs from '../../../src/infrastructure/persistence/etcd/historicalJobs.js';
import memoryEtcd from '../../helpers/memoryEtcd.js';

const request = {
    targetId: 'furnace-demo:phase',
    commandId: 'late-reading-11',
    range: { start: 150, end: 200 },
    requiredContext: { start: 50, end: 250 },
    requiredPosition: 4,
    rulesVersion: '3',
    input: { payload: { readingId: 'demo:11', value: 42 } }
};

let edgeHistoricalWork;
let centralHistoricalWork;

function jobs() {
    return historicalJobs(memoryEtcd().call);
}

describe('historical segment work', () => {
    before(async () => {
        ({ edgeHistoricalWork, centralHistoricalWork } = await import('../../../src/application/segmentState/historicalWork.js'));
    });

    it('routes a single linked interval to central when any required edge context falls outside', async () => {
        const edge = edgeHistoricalWork({ jobs: jobs() });
        const staged = await edge.route(request, [{ start: 100, end: 400 }]);
        assert.equal(staged.route, 'central');
        assert.deepEqual(staged.request, request);
        const replay = await edge.route(request, [{ start: 0, end: 400 }]);
        assert.equal(replay.route, 'central');
        const local = await edge.route({ ...request, commandId: 'different-reading' }, [
            { start: 50, end: 150 }, { start: 150, end: 250 }
        ]);
        assert.equal(local.route, 'local');
    });

    it('keeps a durable request pending through an outage and relays it after restart', async () => {
        const edgeEtcd = memoryEtcd();
        const centralEtcd = memoryEtcd();
        const edgeJobs = historicalJobs(edgeEtcd.call);
        const central = centralHistoricalWork({ jobs: historicalJobs(centralEtcd.call) });
        const offline = edgeHistoricalWork({ jobs: edgeJobs, async send() { throw new Error('offline'); } });
        const staged = await offline.route(request, []);
        await assert.rejects(offline.deliver(staged.request), /offline/u);
        const deliveries = [];
        const online = edgeHistoricalWork({ jobs: historicalJobs(edgeEtcd.call), async send(value) {
            deliveries.push(await central.admit(value));
        } });
        assert.equal((await online.deliver(request)).status, 'delivered');
        assert.equal((await online.deliver(request)).status, 'delivered');
        assert.deepEqual(deliveries.map(delivery => { return delivery.request; }), [request]);
        assert.deepEqual((await edgeJobs.read(request.targetId, request.commandId)).request, request);
    });

    it('waits for replica position before diagnosing missing context', async () => {
        let position = 3;
        const central = centralHistoricalWork({
            jobs: jobs(),
            async readContext() { return { position, coverage: [{ start: 75, end: 200 }] }; }
        });
        await central.admit(request);
        assert.equal((await central.run(request)).status, 'waiting-for-replica');
        position = 4;
        assert.deepEqual((await central.run(request)).result, {
            missing: [{ start: 50, end: 75 }, { start: 200, end: 250 }]
        });
        assert.equal((await central.run(request)).status, 'insufficient-data');
    });

    it('durably records that a completed historical calculation needs no correction', async () => {
        const store = jobs();
        let calculations = 0;
        const central = centralHistoricalWork({
            jobs: store,
            async readContext() { return { position: 4, coverage: [{ start: 0, end: 300 }] }; },
            async calculate() { calculations += 1; return null; }
        });
        await central.admit(request);
        assert.equal((await central.run(request)).status, 'unchanged');
        assert.equal((await store.read(request.targetId, request.commandId)).status, 'unchanged');
        assert.equal((await central.run(request)).status, 'unchanged');
        assert.equal(calculations, 1);
    });

    it('retries the same prepared proposal after losing the connection during commit', async () => {
        const centralEtcd = memoryEtcd();
        const sent = [];
        let position = 4;
        const ports = {
            jobs: historicalJobs(centralEtcd.call),
            async readContext() { return { position, coverage: [{ start: 0, end: 300 }] }; },
            async calculate() { return { segments: [{ segmentId: 'phase-id', expectedRevision: 1, start: 150, end: 200, state: 'off' }] }; },
            async submitProposal(command) {
                sent.push(command);
                if (sent.length === 1) { throw new Error('offline after commit'); }
                return { position: 5, segmentIds: ['phase-id'] };
            }
        };
        const central = centralHistoricalWork(ports);
        await central.admit(request);
        await assert.rejects(central.run(request), /offline after commit/u);
        position = 5;
        const restarted = centralHistoricalWork({ ...ports, jobs: historicalJobs(centralEtcd.call) });
        const result = await restarted.run(request);
        assert.equal(result.status, 'committed');
        assert.deepEqual(result.result, { position: 5, segmentIds: ['phase-id'] });
        assert.equal(sent[0].expectedRevision, 4);
        assert.deepEqual(sent[0], sent[1]);
    });

    it('recomputes an explicitly stale proposal against a newer snapshot with a new command ID', async () => {
        let position = 4;
        const sent = [];
        const central = centralHistoricalWork({
            jobs: jobs(),
            async readContext() { return { position, coverage: [{ start: 0, end: 300 }] }; },
            async calculate() { return { checkpoint: { position } }; },
            async submitProposal(command) {
                sent.push(command);
                if (command.expectedRevision === 4) { throw Object.assign(new Error('stale'), { code: 'STALE_TARGET' }); }
                return { position: 6 };
            }
        });
        await central.admit(request);
        assert.equal((await central.run(request)).status, 'waiting-for-replica');
        assert.equal((await central.run(request)).status, 'waiting-for-replica');
        position = 5;
        assert.equal((await central.run(request)).status, 'committed');
        assert.deepEqual(sent.map(command => { return command.expectedRevision; }), [4, 5]);
        assert.notEqual(sent[0].commandId, sent[1].commandId);
    });

    it('recalculates when a dependency advances while the result target revision stays the same', async () => {
        let sourceRevision = 6;
        const sent = [];
        const central = centralHistoricalWork({
            jobs: jobs(),
            async readContext() { return { position: 4, coverage: [{ start: 0, end: 300 }] }; },
            async calculate() {
                return { checkpoint: { sourceRevision }, sourceRevisions: [{ targetId: 'furnace/input', expectedRevision: sourceRevision }] };
            },
            async submitProposal(command) {
                sent.push(command);
                if (sent.length === 1) { throw Object.assign(new Error('input changed'), { code: 'STALE_DEPENDENCY' }); }
                return { position: 5 };
            }
        });
        await central.admit(request);
        assert.equal((await central.run(request)).status, 'waiting-for-replica');
        sourceRevision = 7;
        assert.equal((await central.run(request)).status, 'committed');
        assert.notEqual(sent[0].commandId, sent[1].commandId);
        assert.deepEqual(sent.map(command => { return command.expectedRevision; }), [4, 4]);
    });
});
