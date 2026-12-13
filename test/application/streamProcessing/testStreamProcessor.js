import assert from 'node:assert/strict';
import memoryEtcd from '../../helpers/memoryEtcd.js';

const scope = { targetId: 'kiln/alerts', task: { processorId: 'kiln-alerts', source: 'readings', runId: 'live' } };
const first = { ...scope, generation: 1, sessionId: 'alpha' };
const second = { ...scope, generation: 2, sessionId: 'beta' };
let createStreamProcessor;
let processingCheckpointStore;

function processor(store, identity, options = {}) {
    return createStreamProcessor({ store, identity, version: 'rules/1', initialState: { total: 0 },
        process(state, { value }) { return { state: { total: state.total + value }, outputs: [state.total + value] }; },
        publish() {}, ...options });
}

describe('stream processing targets', function () {
    before(async function () {
        ({ createStreamProcessor, processingCheckpointStore } = await import('@yarkivaev/scada/stream-processing'));
    });

    it('restores state and retries an unconfirmed result with the same ID before accepting new inputs', async function () {
        const store = processingCheckpointStore(memoryEtcd().call, { assigned() { return true; } });
        const published = [];
        const old = processor(store, first, { publish(output) { published.push(output); throw new Error('confirmation lost'); } });
        await old.start();
        await assert.rejects(old.accept({ id: 'in-1', value: 4 }), /confirmation lost/u);
        const checkpoint = (await store.load(first)).checkpoint;
        assert.equal(checkpoint.state.total, 4);
        assert.equal(checkpoint.pendingOutputs[0].value, 4);
        const next = processor(store, second, { publish(output) { published.push(output); } });
        await next.start();
        await old.stop();
        await next.accept({ id: 'in-1', value: 4 });
        await next.accept({ id: 'in-2', value: 2 });
        assert.deepEqual(published.map(({ generation, value }) => { return [generation, value]; }), [[1, 4], [2, 4], [2, 6]]);
        assert.equal(published[0].outputId, published[1].outputId);
        assert.notEqual(published[1].outputId, published[2].outputId);
        assert.deepEqual((await store.load(second)).checkpoint.pendingOutputs, []);
        await next.stop();
    });

    it('keeps targets independent and rejects an incompatible version even after a lease change', async function () {
        const store = processingCheckpointStore(memoryEtcd().call, { assigned() { return true; } });
        const original = processor(store, first);
        const parallel = processor(store, { ...first, targetId: 'kiln/scores' });
        await original.start();
        await parallel.start();
        await Promise.all([original.accept({ id: 'one', value: 4 }), parallel.accept({ id: 'one', value: 17 })]);
        await assert.rejects(processor(store, second, { version: 'rules/2' }).start(), { code: 'INCOMPATIBLE_PROCESSOR_VERSION' });
        await assert.rejects(original.accept({ id: 'two', value: 1 }), { code: 'STALE_OWNERSHIP' });
        assert.equal((await store.load({ ...first, targetId: 'kiln/scores' })).checkpoint.state.total, 17);
        await Promise.all([original.stop(), parallel.stop()]);
    });

    it('assigns each target to one run per generation while keeping run checkpoints separate', async function () {
        const store = processingCheckpointStore(memoryEtcd().call, { assigned() { return true; } });
        const backfill = { ...first, task: { ...scope.task, runId: 'backfill' }, sessionId: 'other' };
        const live = processor(store, first);
        await live.start();
        await live.accept({ id: 'live-1', value: 4 });
        await assert.rejects(processor(store, backfill).start(), { code: 'STALE_OWNERSHIP' });
        await live.stop();
        await assert.rejects(processor(store, backfill).start(), { code: 'STALE_OWNERSHIP' });

        const nextIdentity = { ...backfill, generation: 2 };
        const next = processor(store, nextIdentity);
        await next.start();
        await assert.rejects(store.load(first), { code: 'STALE_OWNERSHIP' });
        assert.equal((await store.load(nextIdentity)).checkpoint.position, 0);
        await next.stop();
        const resumedIdentity = { ...first, generation: 3 };
        const resumed = processor(store, resumedIdentity);
        await resumed.start();
        assert.equal((await store.load(resumedIdentity)).checkpoint.state.total, 4);
        await resumed.stop();
    });

    it('preserves a legacy task address when the new processor identifier names the same task', async function () {
        const store = processingCheckpointStore(memoryEtcd().call, { assigned() { return true; } });
        const old = { ...first, task: { machineId: 'kiln-alerts', source: 'readings', runId: 'live' } };
        const worker = processor(store, old);
        await worker.start();
        await worker.accept({ id: 'one', value: 2 });
        await assert.rejects(store.load({ ...first, task: { ...scope.task, machineId: 'different' } }), { code: 'BAD_REQUEST' });
        await processor(store, second).start();
        assert.equal((await store.load(second)).checkpoint.state.total, 2);
    });

    it('refuses a replayed input ID carrying different content', async function () {
        const store = processingCheckpointStore(memoryEtcd().call, { assigned() { return true; } });
        const worker = processor(store, first);
        await worker.start();
        await worker.accept({ id: 'one', value: 4 });
        await assert.rejects(worker.accept({ id: 'one', value: 17 }), { code: 'PROCESSING_INPUT_ID_REUSED' });
        assert.equal((await store.load(first)).checkpoint.state.total, 4);
    });
});
