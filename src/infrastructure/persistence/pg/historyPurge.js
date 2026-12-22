import retainMetricReceipts from '../../ingest/db/retainMetricReceipts.js';
import pgHistorySession from './historySession.js';

const oneDayMs = 86400000;
const claimLookbehindMs = 2 * oneDayMs;

function expired(lookbehindMs) {
    return `o.time_ms < $1
            AND NOT EXISTS (SELECT 1 FROM history_work w WHERE w.machine=o.machine
                AND (o.time_ms BETWEEN w.from_ms-${lookbehindMs} AND greatest(w.until_ms,COALESCE(w.end_ms,w.until_ms))+${oneDayMs}
                OR (o.time_ms<w.from_ms-${lookbehindMs} AND NOT EXISTS (SELECT 1 FROM history_observations anchor
                    WHERE anchor.machine=o.machine AND anchor.channel=o.channel AND anchor.time_ms>o.time_ms AND anchor.time_ms<w.from_ms-${lookbehindMs}))))
            AND EXISTS (SELECT 1 FROM history_observations newer WHERE newer.machine=o.machine
                AND newer.channel=o.channel AND newer.time_ms>o.time_ms AND newer.time_ms<$1)`;
}

/** Prune the selected PostgreSQL machines under the caller's history locks. */
export async function purgePostgresObservations(pool, cutoff, machines, now) {
    const { rows } = await pool.query('SELECT max(retention_days) AS days FROM history_topics WHERE machine=ANY($1)', [machines]);
    const retainedDays = rows[0]?.days ?? 0;
    // Claims admitted after this maintenance can use two one-day context windows.
    const horizon = Math.min(cutoff, now - retainedDays * oneDayMs) - claimLookbehindMs;
    await pool.query('SAVEPOINT scoped_postgres_retention');
    try {
        // Claim-preserving metric triggers insert work without a machine advisory lock.
        await pool.query('LOCK TABLE history_work IN SHARE MODE NOWAIT');
        await pool.query("SET LOCAL lock_timeout = '500ms'");
        const result = await pool.query(`DELETE FROM history_observations WHERE ctid IN (
            SELECT o.ctid FROM history_observations o WHERE o.machine=ANY($2) AND ${expired(claimLookbehindMs)}
            ORDER BY o.machine,o.time_ms LIMIT 5000
        )`, [horizon, machines]);
        return result.rowCount;
    } catch (error) {
        if (error.code !== '55P03') { throw error; }
        await pool.query('ROLLBACK TO SAVEPOINT scoped_postgres_retention');
        return null;
    }
}

export default function historyPurge(pool, cutoff, retentionDays, batch) {
    if (!batch) {
        return pool.query(`DELETE FROM history_observations o WHERE ${expired(oneDayMs)}`, [cutoff]).then(async (result) => {
            await retainMetricReceipts(pool, retentionDays);
            return result.rowCount;
        });
    }
    return pgHistorySession(pool, async (client) => {
        const pending = await client.query('SELECT 1 FROM history_work WHERE from_ms < $1 LIMIT 1', [cutoff]);
        if (pending.rowCount) { return { deferred: 'pending work' }; }
        const result = await client.query(`DELETE FROM history_observations WHERE ctid IN (
            SELECT ctid FROM history_observations WHERE time_ms < $1 ORDER BY machine, time_ms LIMIT $2
        )`, [cutoff, batch]);
        await retainMetricReceipts(client, retentionDays);
        return result.rowCount;
    }, 20000);
}
