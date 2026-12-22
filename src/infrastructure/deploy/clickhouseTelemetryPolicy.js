import { createHash } from 'node:crypto';
import { clickhouseHistoryComment as historyComment } from '../persistence/clickhouse/localHistory.js';

function schemaSql(settings) {
    const { retentionDays, coordinatedRetention, ttlMergeSeconds } = settings;
    const expiry = `TTL toDateTime(ts, 'UTC') + INTERVAL ${retentionDays} DAY DELETE`;
    return `CREATE DATABASE IF NOT EXISTS scada;
CREATE TABLE IF NOT EXISTS scada.metrics (
    topic LowCardinality(String),
    ts DateTime64(6, 'UTC') CODEC(Delta, ZSTD(1)),
    value Float64 CODEC(Gorilla, ZSTD(1))
) ENGINE=MergeTree
PARTITION BY toDate(ts)
ORDER BY (topic, ts)
${coordinatedRetention ? '' : expiry}
SETTINGS merge_with_ttl_timeout=${ttlMergeSeconds}, non_replicated_deduplication_window=10000;
${coordinatedRetention ? '' : `ALTER TABLE scada.metrics MODIFY ${expiry};`}
${coordinatedRetention ? `ALTER TABLE scada.metrics MODIFY COMMENT '${historyComment}';` : ''}
ALTER TABLE scada.metrics MODIFY SETTING merge_with_ttl_timeout=${ttlMergeSeconds}, non_replicated_deduplication_window=10000;
`;
}

const migrateRetention = `set -eu
has_ttl=$(clickhouse-client --config-file=/schema/client.xml --query="SELECT position(create_table_query, 'TTL ') > 0 FROM system.tables WHERE database='scada' AND name='metrics' FORMAT TabSeparatedRaw")
case "$has_ttl" in
  1) clickhouse-client --config-file=/schema/client.xml --query='ALTER TABLE scada.metrics REMOVE TTL' ;;
  0) ;;
  *) echo 'Cannot verify raw history TTL state' >&2; exit 1 ;;
esac
`;

function serverConfig(settings) {
    return `<clickhouse>
  <max_server_memory_usage>${settings.memoryBytes}</max_server_memory_usage>
  <mark_cache_size>268435456</mark_cache_size>
  <uncompressed_cache_size>67108864</uncompressed_cache_size>
  <logger><level>warning</level><console>1</console><size>10M</size><count>3</count></logger>
  <query_log><ttl>event_date + INTERVAL 7 DAY DELETE</ttl></query_log>
  <part_log><ttl>event_date + INTERVAL 7 DAY DELETE</ttl></part_log>
  <metric_log remove="remove"/><asynchronous_metric_log remove="remove"/><query_thread_log remove="remove"/><trace_log remove="remove"/><text_log remove="remove"/><opentelemetry_span_log remove="remove"/><processors_profile_log remove="remove"/><query_views_log remove="remove"/><session_log remove="remove"/><zookeeper_log remove="remove"/><filesystem_cache_log remove="remove"/><asynchronous_insert_log remove="remove"/>
  <storage_configuration><disks><default><keep_free_space_bytes>${settings.reserveBytes}</keep_free_space_bytes></default></disks></storage_configuration>
  <prometheus><endpoint>/metrics</endpoint><port>9363</port><metrics>true</metrics><events>true</events><asynchronous_metrics>true</asynchronous_metrics></prometheus>
</clickhouse>`;
}

const users = `<clickhouse><profiles><default><max_threads>2</max_threads><max_memory_usage>1073741824</max_memory_usage><max_bytes_before_external_group_by>268435456</max_bytes_before_external_group_by><max_bytes_before_external_sort>268435456</max_bytes_before_external_sort><date_time_input_format>best_effort</date_time_input_format></default></profiles></clickhouse>`;

/** Compiles local telemetry storage policy without embedding credentials in desired state. */
export default function clickhouseTelemetryPolicy(settings, label = 'ClickHouse telemetry') {
    if (settings.backend !== 'clickhouse' || !settings.image || !settings.serverImage || !settings.secret) {
        throw new Error(`${label} requires ClickHouse images and a credential secret`);
    }
    for (const field of ['retentionDays', 'ttlMergeSeconds', 'reserveBytes', 'memoryBytes', 'batchSize', 'prefetch', 'maxWaitMs']) {
        if (!Number.isSafeInteger(settings[field]) || settings[field] <= 0) { throw new Error(`Invalid ${label.toLowerCase()} ${field}`); }
    }
    if (settings.batchSize > settings.prefetch || settings.retentionDays > 365 || settings.reserveBytes < 1073741824) {
        throw new Error(`Invalid ${label.toLowerCase()} retention or buffer policy`);
    }
    const schema = schemaSql(settings);
    const retentionMigration = settings.coordinatedRetention ? migrateRetention : '';
    const config = serverConfig(settings);
    const schemaJob = `edge-clickhouse-schema-${createHash('sha256').update(schema + retentionMigration).digest('hex').slice(0, 12)}`;
    return { ...settings, schema, retentionMigration, config, users, schemaJob };
}
