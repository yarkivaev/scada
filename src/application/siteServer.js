import centralMetricsSink from '../infrastructure/ingest/telemetry/centralMetricsSink.js';
import centralTelemetryPreflight from '../infrastructure/ingest/telemetry/centralTelemetryPreflight.js';
import centralPolicy from '../infrastructure/ingest/telemetry/centralPolicy.js';
import supervisorSink from './supervisorSink.js';
import plantServer from './plantServer.js';
import plantOperations from './plantOperations.js';
import edgeApi from '../infrastructure/http/edge/edgeApi.js';
import runRetention from '../infrastructure/ingest/db/runRetention.js';
import mqttMetrics from '../infrastructure/ingest/mqtt/mqttMetrics.js';
import operationSyncIngest from '../infrastructure/sync/operationSyncIngest.js';
import { metricsSinkFromPool } from '../infrastructure/persistence/pg/metrics.js';
import startTelemetryIngest from './siteTelemetry.js';
import timelineOperatorFromEnv from './timelineOperatorFromEnv.js';
import { buildSiteOperatorCatalog } from './siteOperatorCatalog.js';
import siteSyncBind from './sync/siteSyncBind.js';
import { collectionEnvironment, startCollection } from './siteCollection.js';

function stompFromEnv(env) {
    return {
        url: env.STOMP_URL,
        login: env.STOMP_LOGIN || 'guest',
        passcode: env.STOMP_PASSCODE || 'guest',
        host: env.STOMP_HOST || '/',
        operatorUser: env.HMI_OPERATOR_USER,
        predeclared: env.SITE_STOMP_PREDECLARED_TOPOLOGY === 'true',
        timelineDestination: env.SITE_TIMELINE_STOMP_DESTINATION,
        alertDestination: env.SITE_ALERTS_STOMP_DESTINATION
    };
}

function mqttConfigFromEnv(env) {
    return {
        size: parseInt(env.BATCH_SIZE || '50', 10),
        interval: parseInt(env.FLUSH_INTERVAL || '5', 10),
        threshold: parseInt(env.CIRCUIT_THRESHOLD || '5', 10),
        timeout: parseInt(env.CIRCUIT_TIMEOUT || '60', 10),
        clientId: env.CLIENT_ID,
        sessionExpiryInterval: parseInt(env.SESSION_EXPIRY || '3600', 10)
    };
}

function mqttSinkForProfile(sink, env) {
    const profile = env.SINK_DB_PROFILE === 'central' ? 'central' : 'edge';
    if (profile === 'edge') {
        return metricsSinkFromPool(sink.pool);
    }
    const url = env.CLICKHOUSE_URL
        || (env.CLICKHOUSE_HOST ? `http://${env.CLICKHOUSE_HOST}:8123` : undefined);
    if (!url) {
        throw new Error('CLICKHOUSE_URL or CLICKHOUSE_HOST is required for central MQTT metrics');
    }
    return centralMetricsSink(env);
}

function startMqtt(sink, env) {
    if (env.HISTORY_AMQP_ENABLED === 'true' && env.SINK_DB_PROFILE !== 'central') { return undefined; }
    if (!env.MQTT_URL || !env.MQTT_TOPICS) {
        return undefined;
    }
    const metricsSink = mqttSinkForProfile(sink, env);
    const pipeline = mqttMetrics(env.MQTT_URL, metricsSink, env.MQTT_TOPICS, mqttConfigFromEnv(env));
    pipeline.start();
    return pipeline;
}

/**
 * Replaces sink persistence with the domain operations port used by plant HTTP and AMQP sync.
 *
 * @param {object} sink - supervisor sink with dataAccess.operations
 * @param {object} [kindSources] - optional non-PG kind sources
 * @returns {object} wrapped operations port
 */
export function bindSiteOperations(sink, kindSources) {
    const ops = plantOperations(sink.dataAccess.operations, kindSources);
    sink.dataAccess.operations = ops;
    return ops;
}

function startOperationSync(sink, env) {
    if (env.SINK_DB_PROFILE === 'edge' || !env.AMQP_URL) {
        return undefined;
    }
    const ingest = operationSyncIngest(
        env.AMQP_URL,
        env.AMQP_OPERATIONS_QUEUE || 'scada.operations.ingest',
        sink.dataAccess.operations,
        { prefetch: parseInt(env.AMQP_PREFETCH || '32', 10) }
    );
    ingest.start();
    return ingest;
}

function plantFactoryWithOperations(plantFactory, ops, sink) {
    return (ctx) => {
        const built = plantFactory({ ...ctx, operations: ops }, sink);
        return Promise.resolve(built).then((p) => {
            if (p.operations) {
                return p;
            }
            return {
                ...p,
                operations: ops,
                init() {
                    p.init();
                }
            };
        });
    };
}

function siteExtraRoutes(catalog, extraRoutes, syncRoutes) {
    return (path, plant, clock) => {
        const userExtra = extraRoutes ? extraRoutes(path, plant, clock) : [];
        return [...catalog.routes, ...syncRoutes, ...userExtra];
    };
}

function startCentralArchive(env) {
    if (env.SINK_DB_PROFILE !== 'central' || !centralPolicy(env.CENTRAL_TELEMETRY_POLICY ?? {}).enabled) { return undefined; }
    const archive = centralMetricsSink(env);
    void archive.start().catch(() => { return undefined; });
    return archive;
}
async function runSiteSink(sink, http, env) {
    await sink.run(http);
    if (env.SINK_DB_PROFILE === 'central') { await centralTelemetryPreflight(env); }
    return startCentralArchive(env);
}

/**
 * Unified site process: supervisor-sink HTTP, plant API, and optional MQTT ingest.
 *
 * @param {object} config - port, basePath, translations, requirePool, plantFactory, extraRoutes, operatorCatalog, kindSources, streams, env, decorateTimeline
 * @returns {Promise<object>} sink, plant, mqtt pipeline
 *
 * @example
 *   await siteServer({ plantFactory: ({ alerts, userDecisions }, sink) => edgePlant(machines, { metrics: sink.dataAccess.metrics, alerts, userDecisions }), kindSources: { temp } });
 */
export default async function siteServer(config) {
    const env = collectionEnvironment(config);
    const sink = supervisorSink(env, { ...config.sinkOptions, stateData: config.stateData });
    const ops = bindSiteOperations(sink, config.kindSources || config.operationSources);
    const http = edgeApi(sink.dataAccess, {
        port: sink.apiPort,
        token: sink.apiToken,
        metricsEnabled: sink.metricsEnabled,
        retentionEnabled: sink.retentionEnabled,
        retentionDays: sink.retentionDays,
        requestTimeoutMs: sink.requestTimeoutMs,
        pool: sink.pool,
        runRetention
    });
    const centralTelemetry = await runSiteSink(sink, http, env);
    const mqtt = startCollection(config, () => { return startMqtt(sink, env); });
    const telemetry = startCollection(config, () => { return startTelemetryIngest(
        env,
        config.streams,
        mqttConfigFromEnv(env),
        sink.pool,
        config.intervalDevices
    ); });
    const operationSync = startCollection(config, () => { return startOperationSync(sink, env); });
    const basePath = config.basePath || '/api/v1';
    const catalog = buildSiteOperatorCatalog(config, basePath, sink, env);
    if (catalog.sync) {
        await catalog.sync.start();
    }
    const syncRoutes = siteSyncBind(env, sink, ops, { topic: config.topic, basePath });
    const plant = await plantServer({
        port: config.port || parseInt(env.PORT || '3000', 10),
        basePath,
        translations: config.translations,
        tagCatalog: config.tagCatalog,
        requirePool: config.requirePool,
        stomp: stompFromEnv(env),
        plantFactory: plantFactoryWithOperations(config.plantFactory, ops, sink),
        extraRoutes: siteExtraRoutes(catalog, config.extraRoutes, syncRoutes),
        timelineOperator: timelineOperatorFromEnv(catalog, env, config),
        operationDecisions: catalog.decisions,
        owners: config.owners,
        decorateTimeline: config.decorateTimeline
    });
    return { sink, sinkHttp:http, plant, mqtt, telemetry, centralTelemetry, operationSync, operatorsSync: catalog.sync };
}
