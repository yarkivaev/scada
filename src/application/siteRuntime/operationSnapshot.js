import publishingOperations from '../sync/publishingOperations.js';

/** Apply an authoritative snapshot in order, then remove records absent from it. */
export default async function reconcileOperationSnapshot({ operations, publish, machine, kind, range }, { rows, key, accept }) {
    for (const row of rows) {
        // eslint-disable-next-line no-await-in-loop -- Preserve source and publication order.
        await accept(row);
    }
    const keys = new Set(rows.map(key).filter((id) => { return typeof id === 'string' && id.length > 0; }));
    const stored = await operations.listForMachine(machine, kind, range);
    const port = publishingOperations(operations, publish);
    for (const row of stored) {
        if (!keys.has(row.key)) {
            // eslint-disable-next-line no-await-in-loop -- Publish each confirmed deletion in store order.
            await port.remove(machine, row.key);
        }
    }
}
