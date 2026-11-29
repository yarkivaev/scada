import { createClient } from '@clickhouse/client';
import operationSyncIngest from '../../infrastructure/sync/operationSyncIngest.js';
import clickhouseMetricsState from '../../infrastructure/persistence/clickhouse/metricsState.js';
import { withTelemetryState } from '../../infrastructure/persistence/stateDataFromPool.js';
import { orderedMetricsIngest } from './telemetry.js';

async function start(writer) {
    await writer.start();
    return writer;
}

/** Receive operations from the broker without routing them back through the publisher. */
export function startInboundOperations(env, operations) {
    if (!env.AMQP_URL || !env.AMQP_OPERATIONS_QUEUE) { return undefined; }
    return start(operationSyncIngest(env.AMQP_URL, env.AMQP_OPERATIONS_QUEUE, operations));
}

/** Start the local ordered PostgreSQL writer only when the site uses that telemetry backend. */
export function startEdgeMetrics(env, metrics) {
    if (env.TELEMETRY_BACKEND === 'clickhouse' || !env.AMQP_URL || !env.AMQP_METRICS_QUEUE) { return undefined; }
    return start(orderedMetricsIngest(env.AMQP_URL, env.AMQP_METRICS_QUEUE, metrics()));
}

/** Attach ClickHouse readers and a profile-supplied history store to site state. */
export function edgeTelemetryReaders(env, { readingsTable, createHistory, historyPool } = {}) {
    if (env.TELEMETRY_BACKEND !== 'clickhouse') { return {}; }
    if (!env.CLICKHOUSE_URL) { throw new Error('CLICKHOUSE_URL is required for edge site'); }
    const client = createClient({ url: env.CLICKHOUSE_URL, username: env.CLICKHOUSE_USER || undefined,
        password: env.CLICKHOUSE_PASSWORD || undefined });
    const metrics = clickhouseMetricsState(client, { readingsTable });
    return {
        localHistory: createHistory && createHistory(client, historyPool()),
        stateData(data, pool) { return withTelemetryState(data, metrics, createHistory ? createHistory(client, pool) : data.history); }
    };
}
