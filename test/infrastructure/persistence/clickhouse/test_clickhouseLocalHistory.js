import assert from 'node:assert/strict';
import * as scada from '@yarkivaev/scada';

const coordinated = { create_table_query: 'CREATE TABLE scada.metrics', comment: 'scada.local-history:stateful-correction-v1' };

function clickhouse(table, command = async () => {}, anchors = []) {
    return {
        async query({ query }) {
            const rows = query.includes('system.tables') ? [table] : anchors;
            return { async json() { return rows; } };
        },
        command
    };
}

describe('ClickHouse local history', function () {
    it('rejects autonomous raw-table TTL before registering history', async function () {
        const storage = clickhouse({ ...coordinated, create_table_query: 'CREATE TABLE scada.metrics TTL ts + INTERVAL 1 DAY' });
        const pool = { async query() { assert.fail('PostgreSQL must stay untouched when raw-table ownership is unsafe'); } };
        const history = scada.clickhouseLocalHistory(storage, pool);
        await assert.rejects(history.configure('machine-7', []), /coordinated retention/u);
    });

    it('requires the durable classifier replay scope columns during readiness', async function () {
        const pool = {
            async query(sql) {
                if (sql.includes('transition_work_id')) { throw new Error('classifier scope migration missing'); }
                return { rows: [], rowCount: 0 };
            }
        };
        await assert.rejects(scada.clickhouseLocalHistory(clickhouse(coordinated), pool).ready(),
            /scope migration missing/u);
    });

    it('commits its durable retention floor before requesting raw deletion', async function () {
        const mutations = [];
        function result(rows = [], rowCount = rows.length) { return { rows, rowCount }; }
        const pool = {
            async connect() {
                return {
                    async query(sql, values) {
                        if (sql.startsWith('SELECT least')) { return result([{ fence: '123456789' }]); }
                        if (sql.startsWith('INSERT INTO history_retention')) {
                            mutations.push(values[1]);
                            return result([{ retained_from: '123456790' }]);
                        }
                        if (sql === 'COMMIT') { mutations.push('committed'); }
                        if (sql.startsWith('WITH ranked')) { return result([], 2); }
                        return result();
                    },
                    release() {}
                };
            }
        };
        const storage = clickhouse(coordinated, async ({ query_params: params }) => {
            assert.deepEqual(mutations, [123456789, 'committed']);
            assert.equal(params.fence, 123456790);
            mutations.push('pruned');
        });
        const history = scada.clickhouseLocalHistory(storage, pool);
        assert.deepEqual(await history.purge(), { retainedFrom: 123456790, checkpointsRemoved: 2 });
        assert.deepEqual(mutations, [123456789, 'committed', 'pruned', 'committed']);
    });

    it('runs opt-in mixed retention without passing PostgreSQL coordinates to ClickHouse', async function () {
        const statements = [];
        const commands = [];
        function result(rows = [], rowCount = rows.length) { return { rows, rowCount }; }
        const pool = {
            async connect() {
                return {
                    async query(sql, values) {
                        statements.push({ sql, values });
                        if (sql.includes('SELECT t.machine,t.topic,s.source_id,s.time_scale')) {
                            return result([
                                { machine: 'kiln-a', topic: 'kiln/input', source_id: null, time_scale: null },
                                { machine: 'line-b', topic: 'line/input', source_id: 'local-clickhouse-raw-v1', time_scale: 1000 }
                            ]);
                        }
                        if (sql.startsWith('SELECT least')) { return result([{ fence: '123456789' }]); }
                        if (sql.startsWith('INSERT INTO history_retention')) { return result([{ retained_from: '123456789' }]); }
                        if (sql.startsWith('DELETE FROM history_observations')) { return result([], 1); }
                        if (sql.startsWith('WITH ranked')) { return result([], 2); }
                        return result();
                    },
                    release() {}
                };
            }
        };
        const storage = clickhouse(coordinated, async (command) => { commands.push(command); }, [{ topic: 'line/input', time: '12345' }]);
        const history = scada.clickhouseLocalHistory(storage, pool, { postgresMachines: ['kiln-a'] });
        assert.deepEqual(await history.purge(), { retainedFrom: 123456789, checkpointsRemoved: 2, postgresObservationsRemoved: 1 });
        assert.deepEqual(commands[0].query_params.topics, ['line/input']);
        assert.match(commands[0].query, /topic IN/u);
        assert.deepEqual(statements.find(({ sql }) => { return sql.startsWith('SELECT least'); }).values[1], ['line-b']);
        assert.deepEqual(statements.find(({ sql }) => { return sql.startsWith('DELETE FROM history_observations'); }).values[1], ['kiln-a']);
    });
});
