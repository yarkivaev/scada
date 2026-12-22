import shopWithTimeline from '../../../../src/application/shopWithTimeline.js';
import identifiedTimeline from '../../../../src/application/segmentState/identifiedTimeline.js';
import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import pg from 'pg';
import contiguousPhases, { phaseAnchors, validatePhaseAnchors } from '../../../../src/infrastructure/ingest/sinks/contiguousPhases.js';
import { segmentRecipient } from '../../../../src/infrastructure/ingest/pipelines/segmentPipeline.js';
import ciContainerImage from '../../../helpers/ciContainerImage.js';

const origin = Date.parse('2026-11-26T14:10:12.840Z');
const iso = millis => { return new Date(millis).toISOString(); };
const track = 'phase-probe';
const anchors = phaseAnchors(JSON.stringify({ [track]: iso(origin) }));

function phase(name, from, until) {
    return {
        type: 'segment', kind: 'phase', machine: track, name,
        start_time: iso(origin + from), end_time: iso(origin + until), duration: (until - from) / 1000
    };
}

async function editSequence(port,row,decisions) {
    const audit = {displayName:'operator',decidedAt:new Date()};
    function edit(part, body) {
        return {segmentId:part.segmentId,expectedRevision:part.revision,targetRevision:part.targetRevision,
            commandId:randomUUID(),...body};
    }
    const change = edit(row,{tags:['setup']});
    await port.identified.update(change,audit);
    await port.identified.update(change,audit);
    assert.equal(decisions.length,1);
    await assert.rejects(port.identified.update(edit(row,{tags:['old']}),audit), /Reload/u);
    const [tagged] = await port.list({});
    const first = {start:iso(origin),end:iso(origin+5000),tag:'setup'};
    const second = {start:first.end,end:iso(origin+10000),tag:'idle'};
    await port.identified.update(edit(tagged,{splits:[first,second]}),audit);
    const parts = await port.list({});
    assert.deepEqual(parts.map(part => {return part.segmentId;}),[row.segmentId,row.segmentId]);
    await port.identified.update(edit(parts[1],{splits:[{...first,end:second.end}]}),audit);
}

async function exerciseIdentity(pool) {
    const decisions = [];
    const userDecisions = { publish(...args) { decisions.push(args); }, publishSplit(...args) { decisions.push(args); } };
    const machine = 'test-furnace';
    const timeline = shopWithTimeline(machine, { pool, userDecisions });
    const port = identifiedTimeline({ pool, machine, timeline, apply:timeline.applyIdentified });
    await pool.query(`INSERT INTO segments(machine,kind,name,start_time,end_time,duration)
        VALUES($1,'phase','off',$2,$3,10)`, [machine,iso(origin),iso(origin+10000)]);
    const [row] = await port.list({});
    assert.ok(row.segmentId);
    const ids = 'SELECT segment_id FROM segments WHERE machine=$1 ORDER BY start_time';
    assert.equal((await pool.query(ids,[machine])).rows[0].segment_id,row.segmentId);
    await editSequence(port,row,decisions);
    const [merged] = await port.list({});
    assert.equal(merged.segmentId,row.segmentId);
    assert.equal(merged.pieceCount,1);
    assert.equal(decisions.length,3);
    assert.equal(decisions[0].at(-1).segmentId,row.segmentId);
}

async function verifyMigration(pool) {
    const id = randomUUID();
    await pool.query(`INSERT INTO segments(machine,kind,name,start_time) VALUES
        ('legacy','phase','off',now()),('legacy','cycle','cycle',now())`);
    await pool.query(`INSERT INTO phase_identity SELECT machine,kind,start_time,name,$1
        FROM segments WHERE machine='legacy' AND kind='phase'`, [id]);
    const migration = new URL('../../../../db/migrations/V0026__segment_uuid.sql', import.meta.url);
    await pool.query(await readFile(migration, 'utf8'));
    assert.equal((await pool.query("SELECT to_regclass('phase_identity') AS old")).rows[0].old, null);
    const read = async machine => {
        const result = await pool.query("SELECT segment_id FROM segments WHERE machine=$1 AND kind='phase'", [machine]);
        return result.rows[0].segment_id;
    };
    assert.equal(await read(track), '398f28f6-7bd7-49fa-9ae3-17c39c484601');
    assert.equal(await read('legacy'), id);
    await pool.query("UPDATE segments SET start_time=start_time+interval '1s' WHERE machine='legacy'");
    assert.equal(await read('legacy'), id);
    await assert.rejects(pool.query("UPDATE segments SET segment_id=$1 WHERE kind='cycle'",[id]), { code:'23505' });
    await pool.query("UPDATE segments SET name='on' WHERE machine='legacy'");
    assert.notEqual(await read('legacy'), id);
}

describe('contiguous PostgreSQL phase storage', function () {
    this?.timeout?.(120000);
    const schema = `contiguous_spec_${randomBytes(8).toString('hex')}`;
    let container;
    let admin;
    let pool;
    let connectionString;

    function openPool() {
        return new pg.Pool({ connectionString, options: `-c search_path=${schema}`, max: 2 });
    }

    async function startPostgres() {
        const { GenericContainer, Wait } = await import('testcontainers');
        container = await new GenericContainer(ciContainerImage('postgres', '16-alpine'))
            .withEnvironment({ POSTGRES_PASSWORD: 'phase-test' })
            .withExposedPorts(5432)
            .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2)).start();
        return `postgres://postgres:phase-test@${container.getHost()}:${container.getMappedPort(5432)}/postgres`;
    }

    before(async () => {
        connectionString = process.env.CONTIGUOUS_TEST_PG_URL ?? await startPostgres();
        admin = new pg.Pool({connectionString, max: 1});
        await admin.query(`CREATE SCHEMA ${schema}`);
        pool = openPool();
        await pool.query(`
            CREATE TABLE segments (
                machine text, kind text, name text, start_time timestamptz, end_time timestamptz,
                duration double precision, options text, tags text, properties text, resolved boolean, consumed boolean DEFAULT true, updated_at timestamptz,
                PRIMARY KEY(machine,kind,start_time)
            );
            CREATE TABLE contiguous_phase_inbox (
                machine text, start_time timestamptz, phase jsonb, PRIMARY KEY(machine,start_time)
            );`);
    });

    after(async () => {
        try {
            await pool?.end();
            if (admin) {
                try { await admin.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`); }
                finally { await admin.end(); }
            }
        } finally {
            await container?.stop();
        }
    });

    function dispatch() {
        return contiguousPhases(pool, anchors, { accept() { throw Error('Unexpected route'); } });
    }
    async function visible() {
        const { rows } = await pool.query('SELECT name,start_time,end_time FROM segments ORDER BY start_time');
        return rows.map(row => { return [row.name, row.start_time.toISOString(), row.end_time.toISOString()]; });
    }
    function expected(rows) {
        return rows.map(row => { return [row.name, row.start_time, row.end_time]; });
    }

    it('publishes a contiguous prefix after delayed delivery, a connection restart, and retries', async () => {
        const first = phase('on', 0, 12001);
        const delayed = phase('off', 12001, 132027);
        const later = phase('on', 132027, 144028);
        await dispatch().accept(later);
        assert.deepEqual(await visible(), []);
        await dispatch().accept(first);
        assert.deepEqual(await visible(), expected([first]));
        const previousPool = pool;
        pool = openPool();
        await previousPool.end();
        await validatePhaseAnchors(pool, anchors);
        assert.deepEqual(await visible(), expected([first]));
        await dispatch().accept(delayed);
        const complete = expected([first, delayed, later]);
        assert.deepEqual(await visible(), complete);
        await dispatch().accept(later);
        await dispatch().accept(phase('on', 1, 132029));
        assert.deepEqual(await visible(), complete);
        assert.equal((await pool.query('SELECT count(*) FROM contiguous_phase_inbox')).rows[0].count, '0');

        const next = phase('off', 144028, 154031);
        const afterNext = phase('on', 154031, 164043);
        await dispatch().accept(afterNext);
        const client = await pool.connect();
        try {
            await client.query('BEGIN');
            await dispatch().acceptMany([next], client);
            assert.deepEqual(await visible(), complete);
        } finally {
            try {
                await client.query('ROLLBACK');
            } finally {
                client.release();
            }
        }
        assert.deepEqual(await visible(), complete);
        await dispatch().accept(next);
        assert.deepEqual(await visible(), expected([first, delayed, later, next, afterNext]));
        assert.equal((await pool.query('SELECT count(*) FROM contiguous_phase_inbox')).rows[0].count, '0');

        const previous = phase('off', 164043, 164043);
        const closed = phase('off', 164043, 176045);
        const open = phase('on', 176045, 176045);
        await dispatch().accept(previous);
        await dispatch().accept({ type: 'phase-transition', machine: track, pieces: [closed, open] });
        assert.deepEqual((await visible()).slice(-2), expected([closed, open]));
        await dispatch().accept({ type: 'phase-transition', machine: track, pieces: [closed, open] });
        assert.deepEqual((await visible()).slice(-2), expected([closed, open]));
    });

    it('keeps the newest pending revision before and after its anchor becomes visible', async () => {
        await pool.query('TRUNCATE segments, contiguous_phase_inbox');
        const next = origin + 5000;
        const pending = { ...phase('off', next - origin, next - origin),
            properties: JSON.stringify({ phase_revision: '12' }) };
        const stale = { ...pending, properties: JSON.stringify({ phase_revision: '11' }) };
        const heartbeat = { ...stale, end_time: iso(next + 2000) };
        await dispatch().accept(heartbeat);
        await dispatch().accept(pending);
        await dispatch().accept(heartbeat);
        await dispatch().accept(phase('on', 0, next - origin));
        const read = async () => {
            const { rows } = await pool.query('SELECT properties FROM segments WHERE start_time=$1', [iso(next)]);
            return JSON.parse(rows[0].properties);
        };
        assert.deepEqual(await read(), { phase_revision: '12' });
        await dispatch().accept(stale);
        await dispatch().accept({ ...pending, properties: 'legacy text' });
        assert.deepEqual(await read(), { phase_revision: '12' });
    });
    describe('phase tags on classification updates', () => {
        async function checkTags(trackType) {
            const machine = `${track}-${trackType}`;
            const anchorsForTrack = trackType === 'contiguous' ? new Map([[machine, iso(origin)]]) : undefined;
            const { dispatch: writer } = segmentRecipient(connectionString, pool, { phaseAnchors: anchorsForTrack });
            const pending = { ...phase('initial', 0, 0), machine, resolved: true };
            const initial = { ...pending, tags: '["initial-label"]' };
            const same = { ...pending, tags: '[]' };
            const changed = { ...same, name: 'different', resolved: false };
            const read = async () => {
                const { rows } = await pool.query('SELECT name,tags,resolved FROM segments WHERE machine=$1', [machine]);
                return rows[0];
            };

            await writer.accept(initial);
            await writer.accept(same);
            assert.deepEqual(await read(), { name: 'initial', tags: initial.tags, resolved: true });
            await writer.accept(changed);
            assert.deepEqual(await read(), { name: 'different', tags: changed.tags, resolved: false });
            await writer.accept({ ...initial, tags: '["replacement-label"]' });
            assert.deepEqual(await read(), { name: 'initial', tags: '["replacement-label"]', resolved: true });
        }

        it('uses the new tags when the ordinary phase changes and preserves tags on replay', () => {return checkTags('ordinary')});
        it('uses the new tags when the contiguous phase changes and preserves tags on replay', () => {return checkTags('contiguous')});
    });

    it('commits UUIDs atomically, rejects stale reopen and rolls back invalid phases', async () => {
        const migration = new URL('../../../../db/migrations/V0024__segment_worker_projection.sql', import.meta.url);
        await pool.query(await readFile(migration, 'utf8'));
        await pool.query('TRUNCATE segments, contiguous_phase_inbox');
        const { dispatch: writer } = segmentRecipient(connectionString, pool, { phaseAnchors: anchors });
        const row = { ...phase('on', 0, 1500), segmentId: '398f28f6-7bd7-49fa-9ae3-17c39c484601',
            revision: 1, targetRevision: 4, duration: 0 };
        await writer.accept(row);
        await writer.accept({ ...row, duration: 1.5, revision: 2, targetRevision: 5 });
        await writer.accept(row);
        await assert.rejects(writer.accept({ ...row, duration: 9, revision: 3, targetRevision: 6 }));
        const { rows } = await pool.query('SELECT segment_id,revision::int,closed FROM segment_worker_projection');
        assert.deepEqual(rows, [{ segment_id: row.segmentId, revision: 2, closed: true }]);
        assert.deepEqual(await visible(), expected([row]));
    });

    it('keeps the owner UUID through retag, split, replay and merge', async () => {
        const migration = new URL('../../../../db/migrations/V0025__phase_identity.sql', import.meta.url);
        await pool.query(await readFile(migration, 'utf8'));
        await verifyMigration(pool);
        await exerciseIdentity(pool);
    });
});
