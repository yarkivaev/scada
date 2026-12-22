import edgeTelemetryRuntime from '../ingest/telemetry/edgeTelemetryRuntime.js';
import { capabilityExit, historySettings } from '../../application/siteRuntime/history.js';
import { processTelemetryIngest } from '../../application/siteRuntime/telemetry.js';

function required(env, name) {
    if (!env[name]) { throw new Error(`${name} is required for edge telemetry`); }
    return env[name];
}

/** Start a dedicated reader with an optional history port supplied by an extension. */
export default async function edgeTelemetryApplication({ env, config, args }, run = edgeTelemetryRuntime) {
    const { history, protocol } = config;
    capabilityExit('telemetry', protocol, args);
    const settings = historySettings(env, protocol);
    await run({
        clickhouse: {
            url: required(env, 'CLICKHOUSE_URL'), username: required(env, 'CLICKHOUSE_USER'), password: required(env, 'CLICKHOUSE_PASSWORD')
        },
        broker: required(env, 'AMQP_URL'),
        queues: [required(env, 'AMQP_METRICS_QUEUE'), ...(settings ? JSON.parse(env.HISTORY_LEGACY_QUEUES ?? '[]') : [])],
        ...(settings && {
            postgres: required(env, 'POSTGRES_URL'),
            history(client, pool) { return history(client, pool, settings); }
        }),
        createInput: processTelemetryIngest,
        inputOptions: {
            size: Number(env.BATCH_SIZE || 256), prefetch: Number(env.AMQP_PREFETCH || 512), maxWaitMs: Number(env.BATCH_WAIT_MS || 1000),
            ...(env.AMQP_PREDECLARED_TOPOLOGY === 'true' && { predeclared: true }),
            ...(env.AMQP_CONSUMER_TAG && { consumerTag: env.AMQP_CONSUMER_TAG })
        },
        port: Number(env.TELEMETRY_HEALTH_PORT || 9093)
    });
}
