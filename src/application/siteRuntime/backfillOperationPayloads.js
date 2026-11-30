import pg from 'pg';

function operations(pool) {
    return {
        async listForMachine(machine, kind) {
            const result = await pool.query(`SELECT machine, occurred_at, kind, key, payload
                FROM operations WHERE machine = $1 AND kind = $2 ORDER BY occurred_at, key`, [machine, kind]);
            return result.rows;
        },
        upsert({ machine, key, payload }) {
            return pool.query('UPDATE operations SET payload = $1::jsonb WHERE machine = $2 AND key = $3',
                [JSON.stringify(payload), machine, key]);
        }
    };
}

async function machines(pool, kind, filter) {
    if (filter) { return filter.split(',').map((id) => { return id.trim(); }).filter(Boolean); }
    const result = await pool.query('SELECT DISTINCT machine FROM operations WHERE kind = $1 ORDER BY machine', [kind]);
    return result.rows.map(({ machine }) => { return machine; });
}

/** Rewrite stored operation payloads in order. The application supplies the transformation and output. */
export default async function backfillOperationPayloads(url, { kind, filter, rewrite, report,
    open = (connectionString) => { return new pg.Pool({ connectionString }); }
}) {
    const pool = open(url);
    try {
        const port = operations(pool);
        const ids = await machines(pool, kind, filter);
        const total = await ids.reduce(async (previous, machine) => {
            const done = await previous;
            const count = await rewrite(port, machine);
            report?.(count, machine);
            return done + count;
        }, Promise.resolve(0));
        return { total, machines: ids.length };
    } finally {
        await pool.end();
    }
}
