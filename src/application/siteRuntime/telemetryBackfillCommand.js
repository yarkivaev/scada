import pg from 'pg';
import { createClient } from '@clickhouse/client';
import telemetryBackfill from '../telemetry/telemetryBackfill.js';
import postgresTelemetrySource from '../../infrastructure/persistence/pg/telemetrySource.js';
import clickhouseTelemetryTarget, { assertClickhouseBackfillMode } from '../../infrastructure/persistence/clickhouse/telemetryTarget.js';

const readonly = '-c default_transaction_read_only=on -c statement_timeout=120000 -c timezone=UTC';

function required(env, name) {
    if (!env[name]) { throw new Error(`${name} is required`); }
    return env[name];
}

function publicError(env, error) {
    let { message } = error;
    for (const name of ['SOURCE_POSTGRES_URL', 'CLICKHOUSE_URL', 'CLICKHOUSE_PASSWORD']) {
        if (env[name]) { message = message.split(env[name]).join('[redacted]'); }
    }
    return { error: message, ...(error.report ? { report: error.report } : {}) };
}

function options(env, value, usage) {
    const source = new URL(required(env, 'SOURCE_POSTGRES_URL'));
    source.searchParams.set('options', readonly);
    const url = required(env, 'CLICKHOUSE_URL');
    const mode = (value || 'copy').toLowerCase();
    if (!['copy', 'verify', 'repair'].includes(mode)) { throw new Error(`Usage: ${usage} copy|verify|repair`); }
    return {
        postgres: { connectionString: source.toString(), max: 1, options: readonly, 'query_timeout': 125000, connectionTimeoutMillis: 15000 },
        clickhouse: { url, username: env.CLICKHOUSE_USER || 'default', password: env.CLICKHOUSE_PASSWORD || '',
            'request_timeout': 125000, 'clickhouse_settings': { 'insert_deduplicate': 0 } },
        mode, from: env.SOURCE_FROM || '1970-01-01T00:00:00Z', pageSize: Number(env.SOURCE_PAGE_SIZE || 20000)
    };
}

async function runBackfill(source, client, config, admission) {
    const target = clickhouseTelemetryTarget(client, admission);
    const report = await telemetryBackfill({ source, target }, {
        mode: config.mode, pageSize: config.pageSize,
        onProgress(progress) { process.stderr.write(`${JSON.stringify({ progress })}\n`); }
    });
    process.stdout.write(`${JSON.stringify(report)}\n`);
}

/** Run the resumable PostgreSQL to ClickHouse backfill with read-only source credentials. */
export default async function telemetryBackfillCommand(env, argument, { admission, usage = 'telemetry-backfill' } = {}) {
    let pool;
    let client;
    let source;
    try {
        const config = options(env, argument, usage);
        pool = new pg.Pool(config.postgres);
        client = createClient(config.clickhouse);
        await assertClickhouseBackfillMode(client, config.mode);
        source = postgresTelemetrySource(pool, { from: config.from });
        await runBackfill(source, client, config, admission);
    } catch (error) {
        process.stderr.write(`${JSON.stringify(publicError(env, error))}\n`);
        process.exitCode = 1;
    } finally {
        try { await source?.close(); }
        finally { await Promise.allSettled([pool?.end(), client?.close()]); }
    }
}
