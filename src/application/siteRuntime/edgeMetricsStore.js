import foldedMetricsSink from '../foldedMetricsSink.js';
import { metricsSinkFromPool as pgMetricsSink } from '../../infrastructure/persistence/pg/metrics.js';

async function save(connection, devices, records, context, begin) {
    context.signal?.throwIfAborted();
    await connection.query(begin);
    await foldedMetricsSink(pgMetricsSink(connection), connection, devices).write(records, context);
    context.signal?.throwIfAborted();
    await connection.query('COMMIT');
}

async function write(pool, devices, records, { context, begin, timeoutMs }) {
    context.signal?.throwIfAborted();
    const client = await pool.connect();
    const connection = { query(text, values) { return client.query({ text, values, 'query_timeout': timeoutMs }); } };
    let fault;
    try {
        await save(connection, devices, records, context, begin);
    } catch (error) {
        fault = error;
        try { await connection.query('ROLLBACK'); }
        catch (rollback) { throw new AggregateError([error, rollback], 'Edge metrics transaction rollback failed'); }
        throw error;
    } finally { client.release(fault); }
}

/** Commit raw telemetry and derived intervals atomically, serializing writers across replicas. */
export default function edgeMetricsStore(pool, devices, { lockKey = 'scada:edge-metrics', timeoutMs = 4000 } = {}) {
    if (typeof lockKey !== 'string' || !/^[\w.:-]+$/u.test(lockKey) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1) {
        throw new TypeError('Invalid metrics transaction lock or deadline');
    }
    const deadline = `'${timeoutMs}ms'`;
    const begin = `BEGIN; SET LOCAL statement_timeout=${deadline}; SET LOCAL lock_timeout=${deadline}; SET LOCAL idle_in_transaction_session_timeout=${deadline}; SELECT pg_advisory_xact_lock(hashtextextended('${lockKey}',0))`;
    return { write(records, context = {}) { return write(pool, devices, records, { context, begin, timeoutMs }); } };
}
