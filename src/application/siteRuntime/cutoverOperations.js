function merged(historic, stored) {
    const byKey = new Map([...historic, ...stored].map((row) => { return [row.key, row]; }));
    return [...byKey.values()].sort((left, right) => { return new Date(left.occurred_at) - new Date(right.occurred_at); });
}

/** Query inclusive intervals split at the first instant owned by the authoritative source. */
export default function cutoverOperations(historic, authoritative, cutover, { kind, label = kind, caller = 'cutoverOperations' } = {}) {
    if (typeof historic?.list !== 'function') { throw new Error(`ClickHouse ${kind} port with list() is required`); }
    if (typeof authoritative?.listForMachine !== 'function') { throw new Error('Postgres operations port with listForMachine() is required'); }
    if (!(cutover instanceof Date) || Number.isNaN(cutover.getTime())) { throw new Error(`${label} must be a valid Date`); }
    return {
        list(machine, range) {
            if (typeof machine !== 'string' || !machine.length) { throw new Error(`machine must be a non-empty string for ${caller}.list`); }
            if (!(range?.from instanceof Date) || !(range?.to instanceof Date)) {
                throw new Error(`range.from and range.to Date are required for machine ${machine}`);
            }
            const { from, to } = range;
            const before = from < cutover ? historic.list(machine, {
                from, to: to < cutover ? to : new Date(cutover.getTime() - 1)
            }) : [];
            const after = to >= cutover ? authoritative.listForMachine(machine, kind, { from: from > cutover ? from : cutover, to }) : [];
            return Promise.all([before, after]).then(([older, newer]) => { return merged(older, newer); });
        }
    };
}
