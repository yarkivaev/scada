import assert from 'node:assert/strict';
import memoryDeliveryStore from '../../../src/infrastructure/persistence/runtime/memoryDeliveryStore.js';

function append(eventId, recipients = ['east', 'west']) {
    return { kind: 'append', event: { eventId }, recipients };
}

function ack(eventId, recipient, admission) {
    return { kind: 'ack', eventId, recipient, admission };
}

function expectPairs(store, admittedPairs, acknowledgedPairs, droppedPairs, pendingPairs) {
    assert.deepEqual(store.accounting(), { admittedPairs, acknowledgedPairs, droppedPairs, pendingPairs });
}

describe('memory delivery admission accounting', () => {
    it('exposes isolated snapshots only while open and counts discarded pairs on reopen', async () => {
        const store = memoryDeliveryStore({ maxBytes: 4096 });
        assert.equal(store.accounting(), null);
        await store.open();
        expectPairs(store, 0, 0, 0, 0);
        await store.mutateMany([append('first'), ack('first', 'east')]);
        const snapshot = store.accounting();
        snapshot.pendingPairs = 100;
        await store.open();
        expectPairs(store, 2, 1, 0, 1);
        await store.close();
        assert.equal(store.accounting(), null);
        await store.close();
        await store.open();
        expectPairs(store, 2, 1, 1, 0);
        assert.equal(store.status().droppedRecords, 0);
        const fresh = memoryDeliveryStore({ maxBytes: 4096 });
        await fresh.open();
        expectPairs(fresh, 0, 0, 0, 0);
    });

    it('counts only successful changes in a mixed batch and ignores duplicate mutations', async () => {
        const store = memoryDeliveryStore({ maxBytes: 4096, maxRecords: 1 });
        await store.open();
        const results = await store.mutateMany([
            append('first'), append('first'), append('first', ['east']), append('second', ['east', 'east']),
            append('x'.repeat(5000)), ack('first', 'unknown'), ack('first', 'east'), ack('first', 'east'),
            append('first'), ack('missing', 'west')
        ]);
        assert.deepEqual(results.map(({ ok }) => { return ok; }),
            [true, true, false, false, false, false, true, true, true, true]);
        expectPairs(store, 2, 1, 0, 1);
        await store.mutateMany([ack('first', 'west'), ack('first', 'west')]);
        expectPairs(store, 2, 2, 0, 0);
        assert.equal(store.status().pending, 0);
    });

    it('drops only remaining recipients and fences stale acknowledgements after readmission', async () => {
        const store = memoryDeliveryStore({ maxBytes: 4096, maxRecords: 1 });
        await store.open();
        await store.mutateMany([append('first')]);
        const [old] = await store.pendingFair();
        await store.mutateMany([ack('first', 'east', old.admission), append('second', ['east', 'west', 'north'])]);
        expectPairs(store, 5, 1, 1, 3);
        await store.mutateMany([append('first'), ack('first', 'west', old.admission)]);
        expectPairs(store, 7, 1, 4, 2);
        assert.equal(store.status().droppedRecords, 2);
        assert.equal(store.status().pending, 1);
        const [current] = await store.pendingFair();
        await store.mutateMany([ack('first', 'west', current.admission)]);
        expectPairs(store, 7, 2, 4, 1);
    });

    it('accounts for multiple evictions triggered by one large admission', async () => {
        const store = memoryDeliveryStore({ maxBytes: 512 });
        await store.open();
        await store.mutateMany([append('first'), append('second')]);
        expectPairs(store, 4, 0, 0, 4);
        await store.mutateMany([append('x'.repeat(420))]);
        expectPairs(store, 6, 0, 4, 2);
    });
});
