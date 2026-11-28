import { createClient } from '@clickhouse/client';
import telemetryIngest from '../../infrastructure/ingest/telemetry/telemetryIngest.js';
import amqpMetricsIngest from '../../infrastructure/ingest/telemetry/amqpMetricsIngest.js';
import clickhouseJsonMetrics from '../../infrastructure/persistence/clickhouse/jsonMetrics.js';

/** Restart an ingest process after an uncertain storage write and report delivery failures. */
export function processTelemetryIngest(url, queue, metrics, {
    halt = () => { process.exit(1); },
    report = (error) => { process.stderr.write(`Telemetry delivery failed: ${error.message}\n`); },
    ...options
} = {}) {
    return telemetryIngest(url, queue, metrics, { ...options, halt, report });
}

/** Start a dedicated RabbitMQ to ClickHouse ingest using the supplied queue and admission policy. */
export function centralTelemetryIngest(env, { defaultQueue, admission }, { metrics, ingest = processTelemetryIngest } = {}) {
    if (!env.CLICKHOUSE_URL) { throw new Error('CLICKHOUSE_URL is required'); }
    if (!env.AMQP_URL) { throw new Error('AMQP_URL is required'); }
    const sink = metrics ? metrics(env.CLICKHOUSE_URL) : clickhouseJsonMetrics(
        createClient({ url: env.CLICKHOUSE_URL, 'request_timeout': 60000 }), admission
    );
    const writer = ingest(env.AMQP_URL, env.AMQP_QUEUE || defaultQueue, sink, {
        size: 256, prefetch: 512, maxWaitMs: 1000, writeTimeoutMs: 45000
    });
    return Promise.resolve(writer.start()).then(() => { return writer; });
}

/** Accept deliveries in order with one message in flight to prevent retry overtaking. */
export function orderedMetricsIngest(url, queue, sink) {
    return amqpMetricsIngest(url, queue, sink, { prefetch: 1, size: 1, maxWaitMs: 250, exclusive: true, writeTimeoutMs: 45000 });
}
