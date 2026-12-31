// Federated deliveries can be replayed through distinct routes after a lost confirmation.
const changed = `
        WHERE (operations.machine, operations.occurred_at, operations.kind, operations.payload)
            IS DISTINCT FROM (EXCLUDED.machine, EXCLUDED.occurred_at, EXCLUDED.kind, EXCLUDED.payload)`;

async function upsertOperation(pool, item, skipUnchanged = false) {
    const existing = await pool.query('SELECT 1 FROM operations WHERE key = $1', [item.key]);
    await pool.query(
        `INSERT INTO operations (
            machine, occurred_at, kind, key, payload
        ) VALUES ($1, $2, $3, $4, $5)
        ON CONFLICT (key) DO UPDATE SET
            machine = EXCLUDED.machine,
            occurred_at = EXCLUDED.occurred_at,
            kind = EXCLUDED.kind,
            payload = EXCLUDED.payload${skipUnchanged ? changed : ''}`,
        [
            item.machine,
            item.occurred_at,
            item.kind,
            item.key,
            item.payload
        ]
    );
    return { created: existing.rows.length === 0 };
}

/**
 * Inserts or updates operations in one PostgreSQL transaction.
 *
 * @param {object} pool - pg pool with connect()
 * @param {Array<object>} items - operations in write order
 * @returns {Promise<Array<{created: boolean}>>} per-row insert flags
 */
async function upsertMany(pool, items) {
    const client = await pool.connect();
    try {
        await client.query('BEGIN');
        const results = [];
        await items.reduce((chain, item) => {
            return chain.then(async () => {
                results.push(await upsertOperation(client, item));
            });
        }, Promise.resolve());
        await client.query('COMMIT');
        return results;
    } catch (err) {
        await client.query('ROLLBACK');
        throw err;
    } finally {
        client.release();
    }
}

function listForMachine(pool, machineId, kind, range) {
    let sql = `SELECT machine, occurred_at, kind, key, payload
        FROM operations WHERE machine = $1 AND kind = $2`;
    const prm = [machineId, kind];
    if (range.from) {
        prm.push(range.from);
        sql += ` AND occurred_at >= $${prm.length}`;
    }
    if (range.to) {
        prm.push(range.to);
        sql += ` AND occurred_at <= $${prm.length}`;
    }
    sql += ' ORDER BY occurred_at';
    return pool.query(sql, prm).then((result) => {
        return result.rows;
    });
}

/**
 * Loads the latest operation for a machine and kind at or before a bound.
 *
 * @param {object} pool - pg pool
 * @param {string} machineId - machine identifier
 * @param {string} kind - operation kind
 * @param {{ to?: Date, before?: Date }} bound - inclusive to or exclusive before
 * @returns {Promise<object|null>} latest row or null
 */
function latestForMachine(pool, machineId, kind, bound) {
    const range = bound || {};
    let sql = `SELECT machine, occurred_at, kind, key, payload
        FROM operations WHERE machine = $1 AND kind = $2`;
    const prm = [machineId, kind];
    if (range.before) {
        prm.push(range.before);
        sql += ` AND occurred_at < $${prm.length}`;
    } else if (range.to) {
        prm.push(range.to);
        sql += ` AND occurred_at <= $${prm.length}`;
    }
    sql += ' ORDER BY occurred_at DESC, key DESC LIMIT 1';
    return pool.query(sql, prm).then((result) => {
        return result.rows[0] || null;
    });
}

function missing(machineId, key) {
    return new Error(`operation '${key}' not found for machine '${machineId}'`);
}

async function getOperation(pool, machineId, key) {
    const result = await pool.query(
        `SELECT machine, occurred_at, kind, key, payload
        FROM operations WHERE machine = $1 AND key = $2`,
        [machineId, key]
    );
    if (result.rows.length === 0) {
        throw missing(machineId, key);
    }
    return result.rows[0];
}

async function removeOperation(pool, machineId, key) {
    const result = await pool.query(
        `DELETE FROM operations WHERE machine = $1 AND key = $2
        RETURNING machine, occurred_at, kind, key, payload`,
        [machineId, key]
    );
    if (result.rows.length === 0) {
        throw missing(machineId, key);
    }
    return result.rows[0];
}

/**
 * Deletes an operation when present. Absence is success.
 *
 * @param {object} pool - pg pool
 * @param {string} machineId - machine identifier
 * @param {string} key - operation storage key
 * @returns {Promise<void>}
 */
function dropOperation(pool, machineId, key) {
    return pool.query(
        'DELETE FROM operations WHERE machine = $1 AND key = $2',
        [machineId, key]
    );
}

/**
 * PostgreSQL operations persistence port for generic machine operations.
 *
 * @param {object} pool - pg pool
 * @returns {object} operations port with upsert, get, remove, drop, listForMachine, latestForMachine
 *
 * @example
 *   const store = operationStatePg(pool);
 *   await store.upsert({ machine: 'm1', key: 'nb-1', kind: 'sample', ... });
 *   await store.latestForMachine('m1', 'sample', { to: new Date() });
 *   await store.remove('m1', 'nb-1');
 *   await store.drop('m1', 'nb-1');
 */
export default function operationStatePg(pool, { skipUnchanged = false } = {}) {
    return {
        upsert(item) {
            return upsertOperation(pool, item, skipUnchanged);
        },
        get(machineId, key) {
            return getOperation(pool, machineId, key);
        },
        remove(machineId, key) {
            return removeOperation(pool, machineId, key);
        },
        drop(machineId, key) {
            return dropOperation(pool, machineId, key);
        },
        listForMachine(machineId, kind, range) {
            return listForMachine(pool, machineId, kind, range);
        },
        latestForMachine(machineId, kind, bound) {
            return latestForMachine(pool, machineId, kind, bound);
        },
        upsertMany(items) {
            return upsertMany(pool, items);
        }
    };
}
