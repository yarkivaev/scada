function identifier(value) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9_.-]{1,96}$/u.test(value)) {
        throw new TypeError('Invalid stage identifier');
    }
    return value;
}

function integer(value) {
    if (!Number.isSafeInteger(value) || value < 0) { throw new RangeError('Expected nonnegative integer'); }
    return value;
}

export function inventory(entries) {
    const keys = new Set();
    return entries.map(({ machine, stage, budgetSeconds, mode = 'periodic' }) => {
        const key = `${identifier(machine)}/${identifier(stage)}`;
        if (keys.has(key) || !integer(budgetSeconds) || !['periodic', 'pending'].includes(mode)) {
            throw new Error('Invalid or duplicate stage');
        }
        keys.add(key);
        return { machine, stage, key, mode, budgetSeconds };
    });
}

function sample(update) {
    const { observedMs, successMs, pending, oldestMs, integrityFault } = update;
    const row = { observedMs: integer(observedMs) };
    if (successMs !== undefined) { row.successMs = integer(successMs); }
    if (pending !== undefined) { row.pending = integer(pending); }
    if (oldestMs !== undefined) { row.oldestMs = integer(oldestMs); }
    if (integrityFault !== undefined) {
        if (typeof integrityFault !== 'boolean') { throw new TypeError('Invalid integrity flag'); }
        row.integrityFault = Number(integrityFault);
    }
    if (row.successMs > observedMs || row.oldestMs > observedMs ||
        (oldestMs !== undefined && !pending)) { throw new Error('Inconsistent stage observation'); }
    return row;
}

function expose({ machine, stage }, row) {
    const lines = [];
    function emit(metric, value) {
        lines.push(`scada_${metric}{machine="${machine}",stage="${stage}"} ${value}`);
    }
    emit('last_observation_timestamp_seconds', row.observedMs / 1000);
    if (row.successMs !== undefined) { emit('stage_last_success_timestamp_seconds', row.successMs / 1000); }
    if (row.pending !== undefined) { emit('pending_items', row.pending); }
    if (row.pending === 0) { emit('oldest_pending_age_seconds', 0); }
    if (row.oldestMs !== undefined) {
        emit('oldest_pending_age_seconds', (row.observedMs - row.oldestMs) / 1000);
    }
    if (row.integrityFault !== undefined) { emit('stage_integrity_fault', row.integrityFault); }
    return lines;
}

/** One full snapshot per configured stage. Scraping does not refresh observations. */
export function stageObservations(entries) {
    const allowed = inventory(entries);
    const index = new Map(allowed.map(item => { return [item.key, item]; }));
    const rows = new Map();
    return {
        observe(machine, stage, update) {
            const key = `${identifier(machine)}/${identifier(stage)}`;
            if (!index.has(key)) { throw new Error('Unknown stage'); }
            const row = sample(update);
            if (rows.get(key)?.observedMs > row.observedMs) { return false; }
            rows.set(key, row);
            return true;
        },
        render() {
            const lines = [];
            for (const entry of allowed) {
                const row = rows.get(entry.key);
                if (row) { lines.push(...expose(entry, row)); }
            }
            return lines.length ? `${lines.join('\n')}\n` : '';
        }
    };
}
