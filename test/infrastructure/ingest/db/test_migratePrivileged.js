import assert from 'assert';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import migrate, { migratePrivileged } from '../../../../src/infrastructure/ingest/db/migrate.js';

function fakePool() {
    const calls = [];
    return {
        calls,
        query(sql, params) {
            calls.push({ sql, params });
            if (sql === 'BEGIN' || sql === 'COMMIT' || sql === 'ROLLBACK') {
                return Promise.resolve({ rowCount: 0 });
            }
            if (sql.includes('schema_migrations')) {
                return Promise.resolve({ rowCount: 0 });
            }
            return Promise.resolve({ rowCount: 0 });
        }
    };
}

describe('migratePrivileged', function() {
    it('applies C0002 revoke migration when connected as admin', async function() {
        const pool = fakePool();
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sink-mig-'));
        const file = 'C0002__central_revoke_delete.sql';
        const sql = `REVOKE DELETE ON segments_${Math.random()} FROM supervisor_sink`;
        await fs.writeFile(path.join(dir, file), sql);
        await migratePrivileged(pool, dir, 'central');
        const revoke = pool.calls.find((item) => {
            return item.sql.includes('REVOKE DELETE');
        });
        assert.ok(revoke, 'privileged migrate must execute revoke statements');
    });

    it('does not apply C0002 during supervisor_sink migrate', async function() {
        const pool = fakePool();
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sink-mig-'));
        const file = 'C0002__central_revoke_delete.sql';
        await fs.writeFile(
            path.join(dir, file),
            'REVOKE DELETE ON segments FROM supervisor_sink'
        );
        await migrate(pool, dir, 'central');
        const revoke = pool.calls.find((item) => {
            return item.sql.includes('REVOKE DELETE');
        });
        assert.strictEqual(revoke, undefined, 'sink migrate must skip C0002');
    });

    it('does not apply E0003 during supervisor_sink migrate', async function() {
        const pool = fakePool();
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sink-mig-'));
        const file = 'E0003__edge_operations_grants.sql';
        await fs.writeFile(
            path.join(dir, file),
            'GRANT SELECT ON operations TO supervisor_sink'
        );
        await migrate(pool, dir, 'edge');
        const grant = pool.calls.find((item) => {
            return item.sql.includes('GRANT SELECT ON operations');
        });
        assert.strictEqual(grant, undefined, 'sink migrate must skip E0003');
    });

    it('does not apply E0004 during supervisor_sink migrate', async function() {
        const pool = fakePool();
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sink-mig-'));
        const file = 'E0004__edge_operations_delete.sql';
        await fs.writeFile(
            path.join(dir, file),
            'GRANT DELETE ON operations TO supervisor_sink'
        );
        await migrate(pool, dir, 'edge');
        const grant = pool.calls.find((item) => {
            return item.sql.includes('GRANT DELETE ON operations');
        });
        assert.strictEqual(grant, undefined, 'sink migrate must skip E0004');
    });

    it('applies E0004 operations delete grant when connected as admin', async function() {
        const pool = fakePool();
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sink-mig-'));
        const file = 'E0004__edge_operations_delete.sql';
        await fs.writeFile(
            path.join(dir, file),
            'GRANT DELETE ON operations TO supervisor_sink'
        );
        await migratePrivileged(pool, dir, 'edge');
        const grant = pool.calls.find((item) => {
            return item.sql.includes('GRANT DELETE ON operations');
        });
        assert.ok(grant, 'privileged migrate must execute E0004 delete grant');
    });

    it('adds processor output generation after the privileged fence table is created', async function() {
        const sink = fakePool();
        const admin = fakePool();
        const migrations = path.resolve('db/migrations');

        await migrate(sink, migrations, 'edge');
        await migratePrivileged(admin, migrations, 'edge');

        const createFence = 'CREATE TABLE IF NOT EXISTS classifier_generation';
        const addGeneration = 'ALTER TABLE classifier_generation ADD COLUMN IF NOT EXISTS applied_generation';
        assert.ok(sink.calls.every(({ sql }) => { return !sql.includes(addGeneration); }));
        const createIndex = admin.calls.findIndex(({ sql }) => { return sql.includes(createFence); });
        const alterIndex = admin.calls.findIndex(({ sql }) => { return sql.includes(addGeneration); });
        assert.ok(createIndex >= 0 && alterIndex > createIndex);
    });

    it('does not apply C0005 during supervisor_sink migrate', async function() {
        const pool = fakePool();
        const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'sink-mig-'));
        const file = 'C0005__central_operators_grants.sql';
        await fs.writeFile(
            path.join(dir, file),
            'GRANT SELECT ON operators TO supervisor_sink'
        );
        await migrate(pool, dir, 'central');
        const grant = pool.calls.find((item) => {
            return item.sql.includes('GRANT SELECT ON operators');
        });
        assert.strictEqual(grant, undefined, 'sink migrate must skip C0005');
    });
});


describe('runtime-state migration opt-in', function () {
    it('skips collector state for ordinary business migrations', async function () {
        const pool = fakePool();
        await migrate(pool, path.resolve('db/migrations'), 'edge');
        assert.equal(pool.calls.some(({ sql }) => { return sql.includes('collector_task_state'); }), false);
    });
    it('explicitly adds collector state without destructive rollback', async function () {
        const pool = fakePool();
        await migrate(pool, path.resolve('db/migrations'), 'edge', { runtimeState: true });
        assert.ok(pool.calls.some(({ sql }) => { return sql.includes('CREATE TABLE IF NOT EXISTS collector_task_state'); }));
        assert.equal(pool.calls.some(({ sql }) => { return /DROP.*collector_task_state/iu.test(sql); }), false);
    });
});
