import assert from 'node:assert/strict';
import * as runtime from '../../src/application/siteRuntime/index.js';

describe('shared site service lifecycle', function() {
    it('creates optional analytics SQL ports without imposing a user-facing catalog', async function() {
        assert.equal(typeof runtime.startAnalyticsRuntime, 'function');
        const touched = [];
        const pool = { query() { return Promise.resolve({ rows: [{ reading: 4 }] }); } };
        const clickhouse = { query(sql) { return sql; } };
        const site = {};
        const env = { POSTGRES_STANDBY_URL: 'postgres://fixture.invalid', ANALYTICS_MCP_PORT: '3200', ANALYTICS_MCP_TOKEN: 'fixture-token' };
        const result = await runtime.startAnalyticsRuntime(env, {
            openPostgres(url) { touched.push(url); return pool; },
            openClickHouse(host) { assert.equal(host, 'localhost'); return clickhouse; },
            createPlant(host, options) { assert.equal(options.connectionString, env.POSTGRES_STANDBY_URL); return site; },
            createApp({ plant, ports }) {
                assert.equal(plant, site);
                assert.equal(ports.queryClickhouse('SELECT 1'), 'SELECT 1');
                return { async listen(port, host) { return { port, host, records: await ports.queryPostgres('SELECT 1') }; } };
            }
        });
        assert.deepEqual(touched, Array(2).fill(env.POSTGRES_STANDBY_URL));
        assert.deepEqual(result, { port: 3200, host: '0.0.0.0', records: [{ reading: 4 }] });
    });

    it('starts embedded edge receivers in order and leaves external collectors to their owner', async function() {
        assert.equal(typeof runtime.startEdgeReceivers, 'function');
        const calls = [];
        const start = (name) => { return () => { calls.push(name); }; };
        const ports = { operations: {}, metrics() { return {}; } };
        const deps = { inbound: start('operations'), edgeMetrics: start('metrics') };
        const additional = [start('extra')];
        await runtime.startEdgeReceivers({ COLLECTOR_MODE: 'external' }, ports, additional, deps);
        assert.deepEqual(calls, []);
        await runtime.startEdgeReceivers({}, ports, additional, deps);
        assert.deepEqual(calls, ['operations', 'metrics', 'extra']);
    });

    it('orders payload backfill and releases the connection on error', async function() {
        const events = [];
        const open = () => {
            return {
                query(sql, args) {
                    events.push([sql.split('\n')[0], args]);
                    return { rows: [{ machine: 'unit-a' }, { machine: 'unit-b' }] };
                },
                end() { events.push('closed'); }
            };
        };
        const result = await runtime.backfillOperationPayloads('postgres://fixture.invalid', {
            kind: 'measurement', open,
            async rewrite(store, machine) {
                await store.listForMachine(machine, 'measurement');
                return 1;
            }
        });
        assert.deepEqual(result, { total: 2, machines: 2 });
        assert.deepEqual(events.slice(0, -1).map((entry) => { return entry[1]; }), [
            ['measurement'], ['unit-a', 'measurement'], ['unit-b', 'measurement']
        ]);
        assert.equal(events.at(-1), 'closed');
        await assert.rejects(runtime.backfillOperationPayloads('postgres://fixture.invalid', {
            kind: 'measurement', filter: 'unit-a', open,
            rewrite() { throw new Error('fixture failure'); }
        }), /fixture failure/u);
        assert.equal(events.at(-1), 'closed');
    });
});
