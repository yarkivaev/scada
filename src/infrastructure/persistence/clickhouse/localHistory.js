import historyPg, { historyProtocol } from '../pg/history.js';
import historyObservations from './historyObservations.js';
import historyRetention, { rawOperation } from './historyRetention.js';
import { assertSources, retentionScopes } from './historySourceIdentity.js';
import { micros } from './rowBinary.js';

export const clickhouseHistoryComment = `scada.local-history:${historyProtocol}`;

async function checkStorage(client, connection, postgresMachines) {
    const rows = await rawOperation(async (options) => {
        const result = await client.query({
            query: "SELECT create_table_query,comment FROM system.tables WHERE database='scada' AND name='metrics'",
            format: 'JSONEachRow', ...options
        });
        return result.json();
    }, postgresMachines);
    if (rows.length !== 1 || rows[0].comment !== clickhouseHistoryComment || /\bTTL\b/u.test(rows[0].create_table_query)) {
        throw new Error('Local history requires coordinated retention without autonomous ClickHouse TTL');
    }
    await connection.query('SELECT 1 FROM history_admissions LIMIT 0');
    await connection.query('SELECT 1 FROM history_checkpoints LIMIT 0');
    await connection.query('SELECT previous_classifier_key,transition_work_id,transition_from_ms,transition_until_ms,resume_after_ms FROM history_classifiers LIMIT 0');
    await connection.query('SELECT 1 FROM history_corrections LIMIT 0');
    await connection.query('SELECT 1 FROM history_staged_checkpoints LIMIT 0');
    await connection.query('SELECT 1 FROM history_retention LIMIT 0');
    if (postgresMachines) { return retentionScopes(connection, postgresMachines); }
    await assertSources(connection);
    return null;
}

async function historyWatermark(pool, observations) {
    const result = await pool.query('SELECT DISTINCT machine FROM history_topics');
    const machines = result.rows.map(({ machine }) => { return machine; });
    if (!machines.length) { return { observationMs: 0, segmentEndMs: 0 }; }
    const source = observations(pool);
    const times = await Promise.all(machines.map(async (machine) => { return Math.floor((await source.boundary(machine, 0, 0)) / 1000); }));
    const segments = await pool.query(`SELECT COALESCE((EXTRACT(EPOCH FROM max(end_time))*1000)::bigint,0) AS ms
        FROM segments WHERE kind='phase' AND machine=ANY($1)`, [machines]);
    return { observationMs: Math.min(...times), segmentEndMs: Number(segments.rows[0].ms) };
}

/** ClickHouse raw observations with transactional PostgreSQL correction.
 * postgresMachines opts maintenance into pruning named legacy PostgreSQL history alongside ClickHouse.
 * It does not change the history reads, writes, or registration protocol.
 */
export default function clickhouseLocalHistory(client, pool, { retentionDays = 30, now = Date.now, processorProperties = [],
    workPolicy, postgresMachines, classifierTransition } = {}) {
    if (postgresMachines !== undefined && (!Array.isArray(postgresMachines) || !postgresMachines.length
        || postgresMachines.some((machine) => { return typeof machine !== 'string' || !machine.trim(); })
        || new Set(postgresMachines).size !== postgresMachines.length)) {
        throw new TypeError('Mixed retention requires a distinct list of PostgreSQL machines');
    }
    const mixed = postgresMachines && [...postgresMachines];
    function observations(connection) { return historyObservations(client, connection, { now }); }
    function ready(connection = pool) { return checkStorage(client, connection); }
    const history = historyPg(pool, {
        retentionDays, now, timeScale: 1000, processorProperties, observations, workPolicy, classifierTransition,
        timestamp(value) { return Number(micros(value)); }
    });
    return {
        ...history, ready,
        latestObservation(machine) { return observations(pool).latestObservation(machine); },
        watermark() { return historyWatermark(pool, observations); },
        purge() { return historyRetention(client, pool, { retentionDays, now,
            ready: mixed ? (connection) => { return checkStorage(client, connection, mixed); } : ready }); },
        async configure(...args) { await ready(); return history.configure(...args); }
    };
}
