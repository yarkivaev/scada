const paths = ['collection', 'recalculation', 'central'];

async function value(query, expression) {
    const rows = await query(expression);
    if (rows.length !== 1 || !Array.isArray(rows[0]?.value) || rows[0].value.length !== 2) { return Number.NaN; }
    const result = rows[0].value[1];
    return typeof result === 'string' && result.trim() ? Number(result) : Number.NaN;
}

/** A fresh scrape is insufficient. Each predicate also supplies its source event timestamp. */
export default function queueContinuity(query, { clock = Date.now, maxAgeMs = 60000 } = {}) {
    return async function continuity(rule) {
        const checks = rule.proofs?.access ? [...paths, 'access'] : paths;
        const pairs = await Promise.all(checks.map(async (path) => {
            const proof = rule.proofs?.[path];
            if (!proof?.valid || !proof.timestamp) { return { path, valid: false }; }
            try {
                const [valid, timestamp] = await Promise.all([value(query, proof.valid), value(query, proof.timestamp)]);
                const age = clock() - timestamp * 1000;
                const current = valid === 1 && timestamp > 0 && age >= 0 && age <= maxAgeMs;
                return { path, valid: current, ...(current && { at: timestamp * 1000 }) };
            } catch { return { path, valid: false }; }
        }));
        return {
            ...Object.fromEntries(pairs.map(({ path, valid }) => { return [path, valid]; })),
            observedAt: Object.fromEntries(pairs.filter(({ valid }) => { return valid; }).map(({ path, at }) => { return [path, at]; }))
        };
    };
}
