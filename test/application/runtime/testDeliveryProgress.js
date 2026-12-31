import assert from 'node:assert/strict';
import deliveryQueue from '../../../src/application/runtime/deliveryQueue.js';

const first = { id: 'first', type: 'amqp', url: 'amqp://first.invalid' };
const second = { id: 'second', type: 'amqp', url: 'amqp://second.invalid' };
const event = { eventId: 'sample', body: Buffer.from('reading') };

function idle(admittedPairs, acknowledgedPairs, droppedPairs, pendingPairs) {
    return { admittedPairs, acknowledgedPairs, droppedPairs, pendingPairs,
        inFlight: 0, draining: false, queuedOperations: 0, queuedBytes: 0 };
}

function fixture(expected) {
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    let writes = 0;
    const queue = deliveryQueue({
        maxBytes: 10000, maxRecords: 1, failureCooldownMs: 0,
        factory() {
            return { write() {
                writes += 1;
                if (writes === expected) { started.resolve(); }
                return writes <= expected ? release.promise : Promise.resolve();
            } };
        }
    });
    return { queue, started: started.promise, release };
}

describe('Delivery progress in the in-memory queue', () => {
    it('counts outstanding recipients and their reserved acknowledgements until write settles', async () => {
        const { queue, started, release } = fixture(2);
        try {
            assert.equal(queue.progress(), null);
            await queue.open();
            assert.deepEqual(queue.progress(), idle(0, 0, 0, 0));
            await queue.accept(event, [first, second]);
            assert.deepEqual(queue.progress(), idle(2, 0, 0, 2));
            const drain = queue.drain();
            await started;
            const held = queue.progress();
            assert.ok(held.queuedBytes > 0);
            assert.deepEqual(held, { ...idle(2, 0, 0, 2), inFlight: 2, draining: true,
                queuedOperations: 2, queuedBytes: held.queuedBytes });
            release.resolve();
            assert.deepEqual(await drain, { delivered: 2, failed: 0 });
            assert.deepEqual(queue.progress(), idle(2, 2, 0, 0));
            assert.equal(held.inFlight, 2);
        } finally {
            release.resolve();
            await queue.close();
        }
        assert.equal(queue.progress(), null);
    });

    it('ignores a stale acknowledgement after eviction and readmission of the same event', async () => {
        const { queue, started, release } = fixture(1);
        try {
            await queue.open();
            await queue.accept(event, [first]);
            const drain = queue.drain();
            await started;
            await queue.accept({ ...event, eventId: 'replacement' }, [first]);
            await queue.accept(event, [first]);
            assert.equal(queue.progress().inFlight, 1);
            assert.equal(queue.progress().droppedPairs, 2);
            release.resolve();
            await drain;
            assert.deepEqual(queue.progress(), idle(3, 0, 2, 1));
            assert.deepEqual(await queue.drain(), { delivered: 1, failed: 0 });
            assert.deepEqual(queue.progress(), idle(3, 1, 2, 0));
        } finally {
            release.resolve();
            await queue.close();
        }
    });

    it('releases the reservation on a failed write without acknowledging the pending pair', async () => {
        const { queue, started, release } = fixture(1);
        try {
            await queue.open();
            await queue.accept(event, [first]);
            const drain = queue.drain();
            await started;
            assert.equal(queue.progress().inFlight, 1);
            release.reject(new Error('write failed'));
            assert.deepEqual(await drain, { delivered: 0, failed: 1 });
            assert.deepEqual(queue.progress(), idle(1, 0, 0, 1));
            assert.deepEqual(await queue.drain(), { delivered: 1, failed: 0 });
            assert.deepEqual(queue.progress(), idle(1, 1, 0, 0));
        } finally {
            release.resolve();
            await queue.close();
        }
    });
});
