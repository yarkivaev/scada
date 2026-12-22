function changedRows(rows, { fold, field, initial }) {
    let prefix = initial;
    const updates = [];
    for (const row of rows) {
        prefix = fold(prefix, row);
        if (row.payload?.[field] !== prefix) {
            const { machine, occurred_at: occurredAt, kind, key } = row;
            updates.push({ machine, occurred_at: occurredAt, kind, key, payload: { ...row.payload, [field]: prefix } });
        }
    }
    return updates;
}

function forEachInOrder(items, apply) {
    return items.reduce((chain, item) => { return chain.then(() => { return apply(item); }); }, Promise.resolve());
}

function port(store, kind, recompute, ensure) {
    if (!store || typeof store.upsert !== 'function') { throw new Error('Operations port must have an upsert() method'); }
    return {
        listForMachine(...args) { return store.listForMachine(...args); },
        latestForMachine(...args) {
            if (typeof store.latestForMachine !== 'function') { throw new Error('Operations port must have a latestForMachine() method'); }
            return store.latestForMachine(...args);
        },
        stream: store.stream,
        get(...args) { return store.get(...args); },
        ensure(machineIds) { return ensure(store, machineIds); },
        async upsert(item) {
            await store.upsert(item);
            if (item.kind === kind) { await recompute(store, item.machine); }
        },
        async upsertMany(items) {
            if (typeof store.upsertMany !== 'function') { throw new Error('Operations port must have an upsertMany() method'); }
            await store.upsertMany(items);
            const machines = [...new Set(items.filter((item) => { return item.kind === kind; }).map((item) => { return item.machine; }))];
            await forEachInOrder(machines, (id) => { return recompute(store, id); });
        },
        async remove(machineId, key) {
            const removed = await store.remove(machineId, key);
            if (removed.kind === kind) { await recompute(store, machineId); }
            return removed;
        }
    };
}

/** Persist a running prefix over one operation kind, using the application's fold. */
export default function operationPrefixes({ kind, field, fold, initial = 0, present = (value) => { return typeof value === 'number'; } }) {
    async function recompute(store, machine) {
        const rows = await store.listForMachine(machine, kind, {});
        const updates = changedRows(rows, { fold, field, initial });
        await forEachInOrder(updates, (item) => { return store.upsert(item); });
        return updates.length;
    }
    async function ensure(store, machineIds) {
        let recomputed = 0;
        await forEachInOrder(machineIds || [], async (id) => {
            const latest = await store.latestForMachine(id, kind, { to: new Date() });
            if (latest && !present(latest.payload?.[field])) {
                await recompute(store, id);
                recomputed += 1;
            }
        });
        return recomputed;
    }
    return { recompute, ensure, wrap(store) { return port(store, kind, recompute, ensure); } };
}
