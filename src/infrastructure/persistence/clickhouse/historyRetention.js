import { sourceId } from './historySourceIdentity.js';
import { purgePostgresObservations } from '../pg/historyPurge.js';

function coordinate(value) {
    const number = Number(value);
    if (!Number.isSafeInteger(number)) { throw new Error('Exact retention coordinate required'); }
    return number;
}
async function unseeded(pool, machines) {
    const result = await pool.query(`SELECT 1 FROM history_work w JOIN history_classifiers k ON k.machine=w.machine
        WHERE ($1::text[] IS NULL OR w.machine=ANY($1))
        AND NOT EXISTS(SELECT 1 FROM history_checkpoints c WHERE c.machine=w.machine AND c.classifier_key=k.classifier_key
            AND c.valid AND c.time_ms<COALESCE(w.cursor_ms,w.from_ms)) LIMIT 1`, [machines]);
    return result.rowCount > 0;
}
async function watermark(pool, cutoff, scope) {
    const result = await pool.query(`SELECT least($1::bigint,
        COALESCE((SELECT min(from_ms-86400000000) FROM history_work WHERE $2::text[] IS NULL OR machine=ANY($2)),$1),
        COALESCE((SELECT min(transition_from_ms) FROM history_classifiers WHERE $2::text[] IS NULL OR machine=ANY($2)),$1),
        COALESCE((SELECT min(a.time_ms) FROM history_admissions a WHERE $3::text[] IS NULL OR a.topic=ANY($3)
            OR NOT EXISTS (SELECT 1 FROM history_topics t WHERE t.topic=a.topic)),$1),
        COALESCE((SELECT min(seed.time_ms) FROM history_work w JOIN history_classifiers k ON k.machine=w.machine
            CROSS JOIN LATERAL (SELECT time_ms FROM history_checkpoints c WHERE c.machine=w.machine AND c.classifier_key=k.classifier_key
                AND c.valid AND c.time_ms<COALESCE(w.cursor_ms,w.from_ms) ORDER BY time_ms DESC LIMIT 1) seed
            WHERE $2::text[] IS NULL OR w.machine=ANY($2)),$1)) AS fence`, [cutoff, scope?.machines ?? null, scope?.topics ?? null]);
    return coordinate(result.rows[0].fence);
}
function compactCheckpoints(pool, fence, machines) {
    return pool.query(`WITH ranked AS (
        SELECT c.machine,c.classifier_key,c.time_ms,row_number() OVER(PARTITION BY c.machine,c.classifier_key,c.valid,c.time_ms/COALESCE(t.bucket_ms,30000000) ORDER BY c.time_ms DESC) AS n
        FROM history_checkpoints c LEFT JOIN (SELECT machine,max(bucket_ms) AS bucket_ms FROM history_topics GROUP BY machine) t ON t.machine=c.machine
        WHERE $2::text[] IS NULL OR c.machine=ANY($2)
    ), protected AS (
        SELECT machine,classifier_key,max(time_ms) AS time_ms FROM history_checkpoints
            WHERE valid AND time_ms<$1 AND ($2::text[] IS NULL OR machine=ANY($2)) GROUP BY machine,classifier_key
        UNION SELECT c.machine,c.classifier_key,c.time_ms FROM history_work w JOIN history_classifiers k ON k.machine=w.machine
            CROSS JOIN LATERAL (SELECT machine,classifier_key,time_ms FROM history_checkpoints c WHERE c.machine=w.machine AND c.classifier_key=k.classifier_key
                AND c.valid AND c.time_ms<COALESCE(w.cursor_ms,w.from_ms) ORDER BY time_ms DESC LIMIT 1) c
        WHERE $2::text[] IS NULL OR w.machine=ANY($2)
    ) DELETE FROM history_checkpoints c USING ranked r
        WHERE ($2::text[] IS NULL OR c.machine=ANY($2)) AND c.machine=r.machine AND c.classifier_key=r.classifier_key AND c.time_ms=r.time_ms AND (r.n>1 OR c.time_ms<$1)
        AND NOT EXISTS(SELECT 1 FROM protected p WHERE p.machine=c.machine AND p.classifier_key=c.classifier_key AND p.time_ms=c.time_ms)
        AND NOT EXISTS(SELECT 1 FROM history_classifiers k WHERE k.machine=c.machine AND k.previous_classifier_key=c.classifier_key)`, [fence, machines]);
}
export function rawOperation(operation, scoped) {
    if (!scoped) { return operation({}); }
    const signal = AbortSignal.timeout(5000);
    const deadline = new Promise((resolve, reject) => {
        signal.addEventListener('abort', () => { reject(signal.reason); }, { once: true });
    });
    return Promise.race([operation({ abort_signal: signal }), deadline]);
}

async function pruneRaw(client, fence, topics) {
    const restriction = topics ? ' AND topic IN {topics:Array(String)}' : '';
    const params = { fence, ...(topics && { topics }) };
    const rows = await rawOperation(async (options) => {
        const result = await client.query({
            query: `SELECT topic,toUnixTimestamp64Micro(max(ts)) AS time FROM scada.metrics
                WHERE ts<fromUnixTimestamp64Micro({fence:Int64})${restriction} GROUP BY topic`,
            query_params: params, format: 'JSONEachRow', ...options
        });
        return result.json();
    }, topics);
    const anchors = rows.map(({ topic, time }) => { return `${Buffer.byteLength(topic)}:${topic}:${time}`; });
    if (topics && !anchors.length) { return; }
    await rawOperation((options) => { return client.command({
        query: `ALTER TABLE scada.metrics DELETE WHERE ts<fromUnixTimestamp64Micro({fence:Int64})${restriction}
            AND concat(toString(length(topic)),':',topic,':',toString(toUnixTimestamp64Micro(ts))) NOT IN {anchors:Array(String)}`,
        query_params: { ...params, anchors }, clickhouse_settings: { mutations_sync: 1 }, ...options
    }); }, topics);
}
async function lockSources(pool) {
    await pool.query("SELECT pg_advisory_xact_lock(hashtextextended('history:configuration',0))");
    const machines = await pool.query('SELECT DISTINCT machine FROM history_topics ORDER BY machine');
    for (const { machine } of machines.rows) {
        // eslint-disable-next-line no-await-in-loop
        await pool.query('SELECT pg_advisory_xact_lock(hashtextextended($1,0))', [`history:${machine}`]);
    }
}
async function transaction(pool, action) {
    const connection = await pool.connect();
    try {
        await connection.query('BEGIN');
        await connection.query("SET LOCAL statement_timeout = '20s'");
        await lockSources(connection);
        const result = await action(connection);
        await connection.query('COMMIT');
        return result;
    } catch (error) {
        await connection.query('ROLLBACK').catch(() => { return undefined; });
        throw error;
    } finally {
        connection.release();
    }
}
/** Persist a monotone raw-history floor BEFORE any independent ClickHouse command.
 * New registrations/late admissions respect this floor even after coordinator restart.
 * A delayed/repeated older mutation can therefore never delete a newly registered dependency.
 */
export default async function clickhouseHistoryRetention(client, pool, { retentionDays, now, ready }) {
    const time = now();
    const cutoff = time - retentionDays * 86400000;
    const plan = await transaction(pool, async (connection) => {
        const scope = await ready(connection);
        const postgresObservationsRemoved = scope
            ? await purgePostgresObservations(connection, cutoff, scope.postgresMachines, time) : undefined;
        if (await unseeded(connection, scope?.machines ?? null)) { return { scope, postgresObservationsRemoved }; }
        const proposed = await watermark(connection, cutoff * 1000, scope);
        const result = await connection.query(`INSERT INTO history_retention(source_id,retained_from) VALUES($1,$2)
            ON CONFLICT(source_id) DO UPDATE SET retained_from=greatest(history_retention.retained_from,excluded.retained_from) RETURNING retained_from`, [sourceId, proposed]);
        return { scope, postgresObservationsRemoved, fence: coordinate(result.rows[0].retained_from) };
    });
    const { scope, fence, postgresObservationsRemoved } = plan;
    const pgResult = scope && postgresObservationsRemoved !== null ? { postgresObservationsRemoved } : {};
    if (postgresObservationsRemoved === null) { pgResult.postgresRetentionDeferred = 'concurrent history work'; }
    if (fence === undefined) { return { deferred: 'unseeded correction', checkpointsRemoved: 0, ...pgResult }; }
    if (!scope) { await pruneRaw(client, fence); }
    const compacted = await transaction(pool, async (connection) => {
        if (scope) {
            const current = await ready(connection);
            if (JSON.stringify(current) !== JSON.stringify(scope)) { throw new Error('History sources changed during retention'); }
            await pruneRaw(client, fence, scope.topics);
        }
        const machines = scope?.machines ?? null;
        await connection.query(`DELETE FROM history_corrections c USING history_work w WHERE c.work_id=w.id
            AND c.generation<>w.generation AND ($1::text[] IS NULL OR w.machine=ANY($1))`, [machines]);
        await connection.query(`DELETE FROM history_staged_checkpoints c USING history_work w WHERE c.work_id=w.id
            AND c.generation<>w.generation AND ($1::text[] IS NULL OR w.machine=ANY($1))`, [machines]);
        return compactCheckpoints(connection, fence, machines);
    });
    return { retainedFrom: fence, checkpointsRemoved: compacted.rowCount, ...pgResult };
}
