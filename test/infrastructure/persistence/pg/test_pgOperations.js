import Database from 'better-sqlite3';
import assert from 'assert';
import operationStatePg from '../../../../src/infrastructure/persistence/pg/operations.js';

describe('pgOperations upsert', function() {
    it('skips an identical sync replay but updates changed values and preserves ordinary upserts', async function() {
        const db = new Database(':memory:');
        try {
            db.exec('CREATE TABLE operations(machine TEXT, occurred_at TEXT, kind TEXT, key TEXT UNIQUE, payload TEXT)');
            const changes = [];
            const pool = { async query(sql, params) {
                const stmt = db.prepare(sql.replace(/\$\d+/gu, '?'));
                if (stmt.reader) { return { rows: stmt.all(...params) }; }
                const { changes: rowCount } = stmt.run(...params);
                changes.push(rowCount);
                return { rows: [], rowCount };
            } };
            const sync = operationStatePg(pool, { skipUnchanged: true });
            const row = { machine: 'm1', occurred_at: '2026-03-01T00:00:00Z', kind: 'sample', key: 'k', payload: '{"v":10}' };
            assert.deepStrictEqual(await sync.upsert(row), { created: true });
            assert.deepStrictEqual(await sync.upsert(row), { created: false });
            await sync.upsert({ ...row, payload: '{"v":11}' });
            await operationStatePg(pool).upsert({ ...row, payload: '{"v":11}' });
            assert.deepStrictEqual(changes, [1, 0, 1, 1]);
        } finally { db.close(); }
    });

    it('uses key conflict target for idempotent write', async function() {
        const queries = [];
        const pool = {
            async query(sql, params) {
                queries.push({ sql, params });
                return { rows: [] };
            }
        };
        const store = operationStatePg(pool, { skipUnchanged: true });
        const key = `id-${Math.random()}`;
        const occurred = new Date('2024-06-01T10:00:00.000Z');
        await store.upsert({
            machine: 'm1',
            occurred_at: occurred,
            kind: 'chem',
            key,
            payload: { carbon: 0.1 }
        });
        const insert = queries.find((entry) => {
            return entry.sql.includes('INSERT INTO operations');
        });
        assert(insert.sql.includes('ON CONFLICT (key)'), 'upsert must target key');
        const columns = ['machine', 'occurred_at', 'kind', 'payload'];
        function tuple(prefix) { return columns.map(field => { return `${prefix}.${field}`; }).join(', '); }
        const guard = `WHERE (${tuple('operations')}) IS DISTINCT FROM (${tuple('EXCLUDED')})`;
        assert(insert.sql.replace(/\s+/gu, ' ').endsWith(guard), 'skip unchanged rows in the same atomic upsert');
    });
});

describe('pgOperations listForMachine', function() {
    it('filters by machine kind and occurred_at range', async function() {
        const queries = [];
        const pool = {
            async query(sql, params) {
                queries.push({ sql, params });
                return { rows: [] };
            }
        };
        const store = operationStatePg(pool);
        const from = new Date('2024-06-01T00:00:00.000Z');
        const to = new Date('2024-06-02T00:00:00.000Z');
        await store.listForMachine('m1', 'chem', { from, to });
        assert(queries[0].sql.includes('machine = $1'), 'list must filter by machine');
        assert(queries[0].sql.includes('kind = $2'), 'list must filter by kind');
        assert(queries[0].sql.includes('occurred_at >='), 'list must filter by range start');
        assert(queries[0].sql.includes('occurred_at <='), 'list must filter by range end');
    });
});

describe('pgOperations latestForMachine', function() {
    it('selects the newest row at or before to for machine and kind', async function() {
        const queries = [];
        const machineId = `m${Math.floor(Math.random() * 9000 + 1000)}`;
        const kind = `kind-${Math.random().toString(36).slice(2, 6)}`;
        const to = new Date('2024-06-02T00:00:00.000Z');
        const pool = {
            async query(sql, params) {
                queries.push({ sql, params });
                return { rows: [] };
            }
        };
        const store = operationStatePg(pool);
        await store.latestForMachine(machineId, kind, { to });
        assert(queries[0].sql.includes('occurred_at <='), 'latest must use inclusive upper bound');
        assert(queries[0].sql.includes('ORDER BY occurred_at DESC'), 'latest must order newest first');
        assert(queries[0].sql.includes('LIMIT 1'), 'latest must return a single row');
        assert.strictEqual(queries[0].params[0], machineId, 'latest cannot skip machine filter');
        assert.strictEqual(queries[0].params[1], kind, 'latest cannot skip kind filter');
        assert.strictEqual(queries[0].params[2], to, 'latest cannot skip to bound');
    });

    it('uses exclusive before bound when provided', async function() {
        const queries = [];
        const before = new Date('2024-06-01T12:00:00.000Z');
        const pool = {
            async query(sql, params) {
                queries.push({ sql, params });
                return { rows: [] };
            }
        };
        const store = operationStatePg(pool);
        await store.latestForMachine('m1', 'sample', { before });
        assert(queries[0].sql.includes('occurred_at <'), 'latest before must be exclusive');
        assert.strictEqual(queries[0].params[2], before, 'latest cannot skip before bound');
    });
});

describe('pgOperations get', function() {
    it('selects by machine and key', async function() {
        const queries = [];
        const machineId = `m${Math.floor(Math.random() * 9000 + 1000)}`;
        const key = `key-${Math.random().toString(36).slice(2)}`;
        const pool = {
            async query(sql, params) {
                queries.push({ sql, params });
                return {
                    rows: [{
                        machine: machineId,
                        occurred_at: new Date('2024-06-01T10:00:00.000Z'),
                        kind: 'chem',
                        key,
                        payload: { lot: 'β' }
                    }]
                };
            }
        };
        const store = operationStatePg(pool);
        await store.get(machineId, key);
        assert(
            queries[0].sql.includes('machine = $1')
            && queries[0].sql.includes('key = $2')
            && queries[0].params[0] === machineId
            && queries[0].params[1] === key,
            'get cannot skip machine-scoped key filter'
        );
    });

    it('rejects when select returns no rows', async function() {
        const pool = {
            async query() {
                return { rows: [] };
            }
        };
        const store = operationStatePg(pool);
        await assert.rejects(
            () => {
                return store.get(`m${Math.random()}`, `missing-${Math.random()}`);
            },
            (err) => {
                return err instanceof Error;
            },
            'get cannot succeed for missing key'
        );
    });
});

describe('pgOperations remove', function() {
    it('deletes by machine and key with returning', async function() {
        const queries = [];
        const machineId = `m${Math.floor(Math.random() * 9000 + 1000)}`;
        const key = `del-${Math.random().toString(36).slice(2)}`;
        const pool = {
            async query(sql, params) {
                queries.push({ sql, params });
                return {
                    rows: [{
                        machine: machineId,
                        occurred_at: new Date('2024-06-01T10:00:00.000Z'),
                        kind: 'bath',
                        key,
                        payload: { action: 'load' }
                    }]
                };
            }
        };
        const store = operationStatePg(pool);
        await store.remove(machineId, key);
        assert(
            queries[0].sql.includes('DELETE FROM operations')
            && queries[0].sql.includes('RETURNING')
            && queries[0].params[0] === machineId
            && queries[0].params[1] === key,
            'remove cannot omit machine-scoped DELETE'
        );
    });

    it('rejects when delete returns no rows', async function() {
        const pool = {
            async query() {
                return { rows: [] };
            }
        };
        const store = operationStatePg(pool);
        await assert.rejects(
            () => {
                return store.remove(`m${Math.random()}`, `missing-${Math.random()}`);
            },
            (err) => {
                return err instanceof Error;
            },
            'remove cannot succeed for missing key'
        );
    });
});

describe('pgOperations drop', function() {
    it('deletes by machine and key without requiring a returned row', async function() {
        const queries = [];
        const machineId = `m${Math.floor(Math.random() * 9000 + 1000)}`;
        const key = `drop-${Math.random().toString(36).slice(2)}`;
        const pool = {
            async query(sql, params) {
                queries.push({ sql, params });
                return { rows: [] };
            }
        };
        const store = operationStatePg(pool);
        await store.drop(machineId, key);
        assert(
            queries[0].sql.includes('DELETE FROM operations')
            && queries[0].params[0] === machineId
            && queries[0].params[1] === key,
            'drop cannot omit machine-scoped DELETE'
        );
    });
});

describe('pgOperations upsertMany', function() {
    it('writes rows inside one begin commit transaction', async function() {
        const calls = [];
        const client = {
            async query(sql) {
                calls.push(sql);
                return { rows: [] };
            },
            release() {
                calls.push('release');
            }
        };
        const pool = {
            async connect() {
                return client;
            }
        };
        const store = operationStatePg(pool);
        const kind = `load-${Math.floor(Math.random() * 900 + 100)}`;
        await store.upsertMany([
            {
                machine: 'm1',
                occurred_at: new Date('2024-06-01T10:00:00.000Z'),
                kind,
                key: `a-${Math.random()}`,
                payload: { lot: 'α' }
            },
            {
                machine: 'm1',
                occurred_at: new Date('2024-06-01T10:00:00.001Z'),
                kind,
                key: `b-${Math.random()}`,
                payload: { lot: 'β' }
            }
        ]);
        assert.deepStrictEqual(
            [calls[0], calls.filter((sql) => {
                return typeof sql === 'string' && sql.includes('INSERT');
            }).length, calls.includes('COMMIT'), calls.includes('release')],
            ['BEGIN', 2, true, true],
            'upsertMany did not commit both inserts in one transaction'
        );
    });

    it('rolls back when a later insert fails', async function() {
        const calls = [];
        const client = {
            async query(sql) {
                calls.push(sql);
                if (sql.includes('INSERT') && calls.filter((entry) => {
                    return typeof entry === 'string' && entry.includes('INSERT');
                }).length > 1) {
                    throw new Error('insert failed');
                }
                return { rows: [] };
            },
            release() {
                calls.push('release');
            }
        };
        const store = operationStatePg({
            async connect() {
                return client;
            }
        });
        let thrown = false;
        try {
            await store.upsertMany([
                {
                    machine: 'm1',
                    occurred_at: new Date(),
                    kind: 'sample',
                    key: `ok-${Math.random()}`,
                    payload: { lot: 'α' }
                },
                {
                    machine: 'm1',
                    occurred_at: new Date(),
                    kind: 'sample',
                    key: `bad-${Math.random()}`,
                    payload: { lot: 'β' }
                }
            ]);
        } catch {
            thrown = true;
        }
        assert.strictEqual(
            thrown && calls.includes('ROLLBACK') && calls.includes('release'),
            true,
            'failed upsertMany did not roll back the transaction'
        );
    });
});
