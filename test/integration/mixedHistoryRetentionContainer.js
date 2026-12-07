import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { createClient } from '@clickhouse/client';
import pg from 'pg';
import { GenericContainer, Wait } from 'testcontainers';
import { clickhouseHistoryComment, clickhouseLocalHistory } from '@yarkivaev/scada';

describe('Mixed history retention', function () {
    this.timeout(120000);
    let postgres;
    let clickhouse;
    let pool;
    let client;
    const day = 86400000;
    const now = Date.UTC(2026, 0, 10);
    const first = now - 4 * day;
    const anchor = now - 3 * day;
    const fresh = now - 1000;
    const timestamp = (value) => { return new Date(value).toISOString().replace('T', ' ').slice(0, -1); };

    before(async function () {
        [postgres, clickhouse] = await Promise.all([
            new GenericContainer('postgres:16-alpine').withEnvironment({ POSTGRES_PASSWORD: 'test' }).withExposedPorts(5432)
                .withWaitStrategy(Wait.forLogMessage(/database system is ready to accept connections/u, 2)).start(),
            new GenericContainer('clickhouse/clickhouse-server:24').withExposedPorts(8123)
                .withWaitStrategy(Wait.forHttp('/ping', 8123)).start()
        ]);
        pool = new pg.Pool({ host: postgres.getHost(), port: postgres.getMappedPort(5432), user: 'postgres', password: 'test' });
        client = createClient({ url: `http://${clickhouse.getHost()}:${clickhouse.getMappedPort(8123)}` });
        for (const migration of ['V0001__baseline', 'E0001__edge_metrics', 'E0006__historical_telemetry',
            'E0009__history_continuation', 'E0010__history_admissions', 'E0011__history_classifier_checkpoints',
            'E0013__history_staged_corrections', 'E0015__history_retention_frontier']) {
            // Migrations depend on preceding DDL.
            // eslint-disable-next-line no-await-in-loop
            await pool.query(await readFile(new URL(`../../db/migrations/${migration}.sql`, import.meta.url), 'utf8'));
        }
        await client.command({ query: 'CREATE DATABASE scada' });
        await client.command({ query: `CREATE TABLE scada.metrics (topic String, ts DateTime64(6), value Float64)
            ENGINE=MergeTree ORDER BY (topic,ts) COMMENT '${clickhouseHistoryComment}'` });
    });

    after(async function () {
        await Promise.allSettled([pool?.end(), client?.close()]);
        await Promise.allSettled([postgres?.stop(), clickhouse?.stop()]);
    });

    it('keeps independent clocks and protects unmanaged ClickHouse data and PostgreSQL work', async function () {
        await pool.query(`INSERT INTO history_topics(machine,topic,channel) VALUES
            ('furnace-a','furnace/power','power'),('furnace-held','held/power','power'),('caster-b','caster/diameter','diameter')`);
        await pool.query("INSERT INTO history_sources(machine,source_id,time_scale) VALUES('caster-b','local-clickhouse-raw-v1',1000)");
        await pool.query(`INSERT INTO history_observations(machine,channel,time_ms,event_id,value) VALUES
            ('furnace-a','power',$1,'old',1),('furnace-a','power',$2,'anchor',2),('furnace-a','power',$3,'recent',3),
            ('furnace-held','power',$1,'held-old',1),('furnace-held','power',$2,'held-anchor',2)`, [first, anchor, fresh]);
        await pool.query("INSERT INTO history_work(id,machine,from_ms,until_ms) VALUES(gen_random_uuid(),'furnace-held',$1,$2)", [first, anchor]);
        await client.insert({ table: 'scada.metrics', format: 'JSONEachRow', values: [
            { topic: 'caster/diameter', ts: timestamp(first), value: 1 },
            { topic: 'caster/diameter', ts: timestamp(anchor), value: 2 },
            { topic: 'caster/diameter', ts: timestamp(fresh), value: 3 },
            { topic: 'unknown/topic', ts: timestamp(first), value: 4 }
        ] });
        const options = { now: () => { return now; }, retentionDays: 1 };
        await assert.rejects(clickhouseLocalHistory(client, pool, options).purge(), /identity migration/u);
        await assert.rejects(clickhouseLocalHistory(client, pool, { ...options, postgresMachines: ['caster-b', 'furnace-a', 'furnace-held'] }).purge(),
            /identity migration/u);

        const result = await clickhouseLocalHistory(client, pool, { ...options, postgresMachines: ['furnace-a', 'furnace-held'] }).purge();
        assert.equal(result.retainedFrom, (now - day) * 1000);
        assert.equal(result.postgresObservationsRemoved, 1);
        const observations = await pool.query('SELECT event_id FROM history_observations ORDER BY event_id');
        assert.deepEqual(observations.rows.map((row) => { return row.event_id; }), ['anchor', 'held-anchor', 'held-old', 'recent']);
        const raw = await client.query({ query: 'SELECT topic,value FROM scada.metrics ORDER BY topic,value', format: 'JSONEachRow' });
        assert.deepEqual(await raw.json(), [
            { topic: 'caster/diameter', value: 2 }, { topic: 'caster/diameter', value: 3 }, { topic: 'unknown/topic', value: 4 }
        ]);
    });
});
