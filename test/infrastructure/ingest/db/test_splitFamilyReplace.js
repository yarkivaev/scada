import assert from 'assert';
import path from 'path';
import { fileURLToPath } from 'url';
import pg from 'pg';
import { GenericContainer, Wait } from 'testcontainers';
import userDecisionSink from '../../../../src/infrastructure/ingest/sinks/userDecisionSink.js';
import alertSink from '../../../../src/infrastructure/ingest/sinks/alertSink.js';
import ciContainerImage from '../../../helpers/ciContainerImage.js';
import migrate, { migratePrivileged } from '../../../../src/infrastructure/ingest/db/migrate.js';
import { checkSplit, familyCover, loadFamily, replaceSplit, splitRows } from '../../../../src/domain/segment/splitFamily.js';

const migrationsDir = path.join(
    path.dirname(fileURLToPath(import.meta.url)),
    '..', '..', '..', '..', 'db', 'migrations'
);

async function bootstrapRoles(adminPool) {
    await adminPool.query(`
        DO $$
        BEGIN
            IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'scada') THEN
                CREATE ROLE scada LOGIN PASSWORD 'scada' SUPERUSER;
            END IF;
            IF NOT EXISTS (SELECT FROM pg_catalog.pg_roles WHERE rolname = 'supervisor_sink') THEN
                CREATE ROLE supervisor_sink LOGIN PASSWORD 'supervisor_sink';
            END IF;
        END
        $$;
    `);
}

describe('split family replace on postgres', function() {
    let container;
    let adminPool;
    let sinkPool;

    before(async function() {
        this.timeout(180000);
        container = await new GenericContainer(ciContainerImage('postgres', '16-alpine'))
            .withExposedPorts(5432)
            .withEnvironment({
                POSTGRES_USER: 'bootstrap',
                POSTGRES_PASSWORD: 'bootstrap',
                POSTGRES_DB: 'scada'
            })
            .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
            .withStartupTimeout(90000)
            .start();
        const host = container.getHost();
        const port = container.getMappedPort(5432);
        const bootstrap = new pg.Pool({
            connectionString: `postgresql://bootstrap:bootstrap@${host}:${port}/scada`
        });
        await bootstrapRoles(bootstrap);
        await bootstrap.end();
        adminPool = new pg.Pool({
            connectionString: `postgresql://scada:scada@${host}:${port}/scada`
        });
        await migrate(adminPool, migrationsDir, 'central');
        await migratePrivileged(adminPool, migrationsDir, 'central');
        sinkPool = new pg.Pool({
            connectionString: `postgresql://supervisor_sink:supervisor_sink@${host}:${port}/scada`
        });
    });

    after(async function() {
        this.timeout(60000);
        if (sinkPool) {
            await sinkPool.end();
        }
        if (adminPool) {
            await adminPool.end();
        }
        if (container) {
            await container.stop();
        }
    });

    it('applies concurrent duplicate broker copies once and preserves distinct events', async function() {
        this.timeout(30000);
        const machine = 'queue-cutover-fixture';
        const startTime = '2026-10-19T06:02:18.000Z';
        const decision = { machine, startTime, username: 'operator', decidedAt: startTime,
            payload: '{"tags":["checked"]}', event: { id: 'decision-1', fingerprint: 'body1' } };
        const decisions = userDecisionSink(sinkPool);
        const alerts = alertSink(sinkPool);
        const alert = { machine, name: 'fixture', message: 'fixture', severity: 'warning', status: 'pending',
            timestamp: startTime, event: { id: 'alert-1', fingerprint: 'body2' } };
        await Promise.all([decisions.accept(decision), decisions.accept(decision), alerts.accept(alert), alerts.accept(alert)]);
        const decisionCount = await sinkPool.query('SELECT count(*)::int AS n FROM user_decisions WHERE machine=$1', [machine]);
        const alertCount = await sinkPool.query('SELECT count(*)::int AS n FROM alerts WHERE machine=$1', [machine]);
        assert.equal(decisionCount.rows[0].n, 1);
        assert.equal(alertCount.rows[0].n, 1);
        await alerts.accept({ ...alert, event: { id: 'alert-2', fingerprint: 'body2' } });
        const distinct = await sinkPool.query('SELECT count(*)::int AS n FROM alerts WHERE machine=$1', [machine]);
        assert.equal(distinct.rows[0].n, 2);
        await assert.rejects(alerts.accept({ ...alert, event: { id: 'alert-1', fingerprint: 'other' } }), /Event ID conflict/u);
    });

    it('rolls back the broker receipt and the tag change when the decision insert fails', async function() {
        this.timeout(30000);
        const machine = 'queue-cutover-rollback-fixture';
        const startTime = '2026-10-19T06:02:18.000Z';
        await adminPool.query("INSERT INTO segments (machine, name, start_time, end_time, duration, tags) VALUES ($1,'off',$2,$2,0,'[]')",
            [machine, startTime]);
        const decisions = userDecisionSink(sinkPool);
        const decision = { machine, startTime, decidedAt: startTime, username: 'operator',
            payload: '{"tags":["checked"]}', event: { id: 'decision-rollback', fingerprint: 'body3' } };
        await assert.rejects(decisions.accept({ ...decision, username: 'bad\0name' }));
        const before = await sinkPool.query('SELECT tags FROM segments WHERE machine=$1', [machine]);
        assert.equal(before.rows[0].tags, '[]');
        await decisions.accept(decision);
        const after = await sinkPool.query('SELECT tags FROM segments WHERE machine=$1', [machine]);
        assert.equal(after.rows[0].tags, '["checked"]');
        const count = await sinkPool.query('SELECT count(*)::int AS n FROM user_decisions WHERE machine=$1', [machine]);
        assert.equal(count.rows[0].n, 1);
    });

    it('drops a stale middle piece and leaves the neighboring on segment', async function() {
        this.timeout(30000);
        const machine = `линия-${Date.now()}`;
        const start = new Date('2026-10-19T06:02:18.000Z');
        const stale = new Date('2026-10-19T06:20:00.000Z');
        const cut = new Date('2026-10-19T06:25:00.000Z');
        const end = new Date('2026-10-19T06:47:06.000Z');
        const onStart = end;
        await adminPool.query(
            `INSERT INTO segments (machine, kind, name, start_time, end_time, duration, tags, properties, resolved)
             VALUES
               ($1, 'phase', 'off', $2, $3, 2690, '["этап_б"]', $4, true),
               ($1, 'phase', 'off', $5, $3, 1600, null, $4, true),
               ($1, 'phase', 'on', $6, $7, 600, '["heating"]', '{}', true)`,
            [machine, start, end, JSON.stringify({ split_of: String(start.getTime()) }), stale, onStart, new Date(onStart.getTime() + 600000)]
        );
        const pieces = splitRows(machine, checkSplit({
            name: 'off', start_time: start, end_time: end, duration: 2690
        }, [
            { start, end: cut, tag: 'этап_б' },
            { start: cut, end, tag: '' }
        ]));
        await replaceSplit(sinkPool, { machine, origin: start.getTime(), pieces });
        const rows = await adminPool.query(
            `SELECT name, start_time, tags FROM segments WHERE machine = $1 ORDER BY start_time`,
            [machine]
        );
        const starts = rows.rows.map(function (row) { return new Date(row.start_time).toISOString(); });
        assert.deepStrictEqual(starts, [start.toISOString(), cut.toISOString(), onStart.toISOString()], 'stale piece remained or the neighbor was deleted');
        assert.strictEqual(rows.rows[1].tags, null, 'untagged piece stored a tag');
        assert.strictEqual(rows.rows[2].name, 'on', 'neighbor heating was rewritten');
    });

    async function seedOff(machine, start, end) {
        const neighbor = new Date(end.getTime() + 600000);
        await adminPool.query(
            `INSERT INTO segments (machine, kind, name, start_time, end_time, duration, tags, resolved)
             VALUES
               ($1, 'phase', 'off', $2, $3, $4, '["этап_б"]', true),
               ($1, 'phase', 'on', $3, $5, 600, '["heating"]', true)`,
            [machine, start, end, (end.getTime() - start.getTime()) / 1000, neighbor]
        );
    }

    async function applyPieces(machine, start, splits) {
        const ordered = checkSplit(familyCover(await loadFamily(adminPool, machine, start)), splits);
        await replaceSplit(sinkPool, {
            machine,
            origin: ordered[0].start.getTime(),
            pieces: splitRows(machine, ordered)
        });
    }

    async function bounds(machine) {
        const rows = await adminPool.query(
            `SELECT name, start_time, end_time FROM segments WHERE machine = $1 ORDER BY start_time`,
            [machine]
        );
        return rows.rows.map(function (row) {
            return {
                name: row.name,
                start: new Date(row.start_time).toISOString(),
                end: new Date(row.end_time).toISOString()
            };
        });
    }

    it('retries an identified split atomically after an audit insert rolls back', async function() {
        this.timeout(30000);
        const machine = 'queue-cutover-split-rollback';
        const start = new Date('2026-10-19T06:02:18.000Z');
        const cut = new Date(start.getTime() + 120000);
        const end = new Date(start.getTime() + 240000);
        await seedOff(machine, start, end);
        const original = await bounds(machine);
        const decision = {
            machine, startTime: start.toISOString(), decidedAt: start.toISOString(), username: 'operator',
            payload: JSON.stringify({ splits: [{ start: start.getTime() / 1000, end: cut.getTime() / 1000, tag: 'checked' },
                { start: cut.getTime() / 1000, end: end.getTime() / 1000, tag: '' }] }),
            event: { id: 'decision-split-rollback', fingerprint: 'split-body' }
        };
        const sink = userDecisionSink(sinkPool);
        await assert.rejects(sink.accept({ ...decision, username: 'bad\0name' }));
        assert.deepEqual(await bounds(machine), original);
        await sink.accept(decision);
        await sink.accept(decision);
        assert.deepEqual(await bounds(machine), [
            { ...original[0], end: cut.toISOString() },
            { ...original[0], start: cut.toISOString() },
            original[1]
        ]);
        const count = await sinkPool.query('SELECT count(*)::int AS n FROM user_decisions WHERE machine=$1', [machine]);
        assert.equal(count.rows[0].n, 1);
    });

    it('keeps the original off bounds when every piece but one is removed', async function() {
        this.timeout(30000);
        const machine = `линия-${Date.now()}-схлоп`;
        const start = new Date('2026-10-19T06:02:18.400Z');
        const cut = new Date('2026-10-19T06:25:00.000Z');
        const end = new Date('2026-10-19T06:47:06.700Z');
        await seedOff(machine, start, end);
        await applyPieces(machine, start, [
            { start, end: cut, tag: 'этап_б' },
            { start: cut, end, tag: 'шлинияа' }
        ]);
        await applyPieces(machine, start, [{ start, end, tag: 'этап_б' }]);
        const shown = await bounds(machine);
        assert.deepStrictEqual(shown, [
            { name: 'off', start: start.toISOString(), end: end.toISOString() },
            { name: 'on', start: end.toISOString(), end: new Date(end.getTime() + 600000).toISOString() }
        ], 'collapsing the family moved the original off bounds or deleted the neighbor');
    });

    it('leaves the stored family in place when the replacement has no pieces', async function() {
        this.timeout(30000);
        const machine = `линия-${Date.now()}-пусто`;
        const start = new Date('2026-10-19T06:08:18.400Z');
        const cut = new Date('2026-10-19T06:31:00.000Z');
        const end = new Date('2026-10-19T06:53:06.700Z');
        await seedOff(machine, start, end);
        await applyPieces(machine, start, [
            { start, end: cut, tag: 'этап_б' },
            { start: cut, end, tag: '' }
        ]);
        const before = await bounds(machine);
        let refused = false;
        try {
            await replaceSplit(sinkPool, { machine, origin: start.getTime(), pieces: [] });
        } catch (err) {
            refused = err instanceof RangeError;
        }
        const after = await bounds(machine);
        assert.deepStrictEqual({ refused, after }, { refused: true, after: before }, 'an empty replacement deleted a piece');
    });
});
