import assert from 'node:assert/strict';

describe('operator-controlled queue reconciliation', () => {
    async function fixture() {
        const { default: operations } = await import('../../../src/application/control/queueOperations.js');
        let time = 100000;
        let row = { revision: 0, state: {} };
        const audit = [];
        const writes = [];
        const binding = { source: 'telemetry', queue: 'unused', key: 'meter.#', arguments: {}, propertiesKey: 'unused-binding' };
        const replacement = { ...binding, queue: 'working', propertiesKey: 'working-binding' };
        const snapshot = {
            revision: 'plant-1', complete: true, quorum: true, bindings: [binding, replacement],
            health: [{ queue: 'unused', state: 'degraded', reason: 'no-consumer', confirmed: true }, { queue: 'working', state: 'healthy' }], continuity: { collection: true, recalculation: true, central: true }
        };
        const store = {
            async read() { return structuredClone(row); },
            async commit(revision, state, entry) {
                if (row.revision !== revision) { return false; }
                audit.push(entry);
                row = { revision: revision + 1, state: structuredClone(state) };
                return true;
            }
        };
        const service = operations({
            store, node: 'edge', now: () => { return time; },
            rules: [{ id: 'retire-unused', binding, replacement, autonomous: true }],
            async observe() { return { ...structuredClone(snapshot), at: time }; },
            async detach(target) {
                writes.push(target);
                if (!snapshot.continuity.observedAt) {
                    time += 1;
                    snapshot.continuity.observedAt = { collection: time, recalculation: time, central: time };
                }
                snapshot.bindings = snapshot.bindings.filter(({ queue }) => { return queue !== target.queue; });
            },
            async attach(target) {
                writes.push(target);
                time += 1;
                snapshot.continuity.observedAt = { collection: time, recalculation: time, central: time };
                snapshot.bindings.push({ ...target, propertiesKey: binding.propertiesKey });
            }
        });
        return { service, store, snapshot, writes, audit, advance(ms) { time += ms; } };
    }

    it('in observation mode publishes the exact proposed change and makes zero broker writes', async () => {
        const { service, writes, audit } = await fixture();
        const [plan] = await service.tick();
        assert.equal(plan.binding.queue, 'unused');
        assert.equal(plan.replacement.queue, 'working');
        assert.equal(plan.status, 'proposed');
        assert.equal(writes.length, 0);
        assert.equal(audit[0].event, 'proposed');
        await assert.rejects(service.approve(plan.id, 'operator'), /mode/u);
    });

    it('requires approval of the exact plan and journals a verified application with operator identity', async () => {
        const { service, writes, audit } = await fixture();
        const [plan] = await service.tick();
        await service.mode('approval', 'admin');
        await assert.rejects(service.approve('other', 'operator'), /plan/u);
        await service.approve(plan.id, 'operator');
        await service.tick();
        await service.tick();
        assert.equal((await service.status(plan.id)).status, 'applied');
        assert.deepEqual(writes.map(({ queue }) => {return queue}), ['unused']);
        assert.equal(audit.find(({ event }) => {return event === 'approved'}).actor, 'operator');
        assert.deepEqual(audit.slice(-3).map(({ event }) => {return event}), ['applying', 'dispatching', 'applied']);
        const restore = await service.rollback(plan.id, 'operator');
        await service.approve(restore.id, 'operator');
        await service.tick();
        assert.equal((await service.status(restore.id)).status, 'applied');
        assert.deepEqual(writes.map(({ queue }) => {return queue}), ['unused', 'unused']);
    });

    it('invalidates approval if assignments change and refuses writes without quorum or central progress', async () => {
        const { service, snapshot, writes } = await fixture();
        const [plan] = await service.tick();
        await service.mode('approval', 'admin');
        await service.approve(plan.id, 'operator');
        snapshot.revision = 'plant-2';
        await service.tick();
        assert.equal((await service.status(plan.id)).status, 'stale');
        const [current] = await service.tick();
        await service.approve(current.id, 'operator');
        snapshot.quorum = false;
        await service.tick();
        snapshot.quorum = true;
        snapshot.continuity.central = false;
        await service.tick();
        assert.equal(writes.length, 0);
    });

    it('refuses dispatch if an assignment changes after the action was journaled', async () => {
        const { service, snapshot, store, writes } = await fixture();
        const [plan] = await service.tick();
        await service.mode('approval', 'admin');
        await service.approve(plan.id, 'operator');
        const commit = store.commit;
        store.commit = async (revision, state, entry) => {
            const saved = await commit(revision, state, entry);
            if (saved && entry.event === 'applying') { snapshot.revision = 'plant-moved-during-claim'; }
            return saved;
        };
        await service.tick();
        assert.equal((await service.status(plan.id)).status, 'stale');
        assert.equal(writes.length, 0);
    });

    it('honors a durable pause, expiry and a failed audit write', async () => {
        const { service, store, advance, writes } = await fixture();
        const [plan] = await service.tick();
        await service.mode('approval', 'admin');
        await service.approve(plan.id, 'operator');
        await service.mode('observe', 'admin');
        await service.tick();
        assert.equal(writes.length, 0);
        await service.mode('approval', 'admin');
        advance(900001);
        await service.tick();
        assert.equal((await service.status(plan.id)).status, 'stale');
        const [current] = await service.tick();
        await service.approve(current.id, 'operator');
        store.commit = async () => { throw new Error('journal unavailable'); };
        await assert.rejects(service.tick(), /journal unavailable/u);
        assert.equal(writes.length, 0);
    });

    it('waits for post-change progress in all three paths and never retries an unconfirmed write', async () => {
        const { service, snapshot, writes, advance } = await fixture();
        const times = { collection: 100000, recalculation: 100000, central: 100000 };
        snapshot.continuity.observedAt = times;
        const [plan] = await service.tick();
        await service.mode('approval', 'admin');
        await service.approve(plan.id, 'operator');
        advance(1000);
        await service.tick();
        assert.equal((await service.status(plan.id)).status, 'verifying');
        times.collection = 101001;
        times.recalculation = 101001;
        advance(10);
        await service.tick();
        assert.equal((await service.status(plan.id)).status, 'verifying');
        times.central = 101001;
        await service.tick();
        assert.equal((await service.status(plan.id)).status, 'applied');
        assert.equal(writes.length, 1);
    });

    it('requires an explicit switch to the autonomous mode', async () => {
        const { service, writes, audit } = await fixture();
        await service.tick();
        await service.mode('autonomous', 'admin');
        await service.tick();
        assert.equal(writes.length, 1);
        assert.equal(audit.find(({ event }) => {return event === 'applying'}).actor, 'autonomous:retire-unused');
    });
});
