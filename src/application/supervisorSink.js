import { phaseAnchors } from '../infrastructure/ingest/sinks/contiguousPhases.js';
import ingestHealth from './ingestHealth.js';
import segmentTransactionConfig from './segmentTransactionConfig.js';
import segmentBatchStats from './segmentBatchStats.js';
import historyReplicaRelay from './historyReplicaRelay.js';
import { historyReplication } from '../infrastructure/persistence/pg/historyReplicaOutbox.js';
import historyTelemetry from '../infrastructure/ingest/telemetry/historyTelemetry.js';
import segmentPipeline, {
    segmentRecipient, segmentsIngestDestination
} from '../infrastructure/ingest/pipelines/segmentPipeline.js';
import decisionPipeline from '../infrastructure/ingest/pipelines/decisionPipeline.js';
import alertPipeline from '../infrastructure/ingest/pipelines/alertPipeline.js';
import migrate, { migratePrivileged, verifyMigrations } from '../infrastructure/ingest/db/migrate.js';
import stateDataFromPool from '../infrastructure/persistence/stateDataFromPool.js';
import { parseRequestTimeoutMs } from '../infrastructure/ingest/parseRequestTimeoutMs.js';
import pg from 'pg';
import { holdClient } from '../infrastructure/persistence/postgresPool.js';
import path from 'path';
import { fileURLToPath } from 'url';

const appRoot = path.dirname(fileURLToPath(import.meta.url));

/**
 * Reads deployment environment into a normalized config object.
 * `COLLECTOR_MODE=external` or `SINK_PIPELINES=false` leaves Postgres and the state HTTP API in this process
 * and leaves the STOMP consumers to another container.
 *
 * @param {NodeJS.ProcessEnv} env - process environment
 * @returns {object} deployment configuration
 */
function milliseconds(env, key, fallback) {
    const value = Number(env[key] ?? fallback);
    if (!Number.isSafeInteger(value) || value < 1) { throw new TypeError(`${key} must be a positive integer`); }
    return value;
}

function historyRepair(value) {
    if (value === undefined) { return true; }
    if (value !== 'true' && value !== 'false') {
        throw new TypeError('SEGMENT_REPAIR_HISTORY_ON_START must be true or false');
    }
    return value === 'true';
}

function migrationMode(value = 'apply') {
    if (!['apply', 'verify'].includes(value)) {
        throw new TypeError('SUPERVISOR_MIGRATIONS must be apply or verify');
    }
    return value;
}

function processorOutputs(env) {
    return {
        acceptProcessorOutputs: env.SEGMENT_PROCESSOR_OUTPUTS === 'true',
        processorReplica: env.SEGMENT_PROCESSOR_REPLICA_EXCHANGE ? historyReplication({
            exchange: env.SEGMENT_PROCESSOR_REPLICA_EXCHANGE,
            routingKey: env.SEGMENT_PROCESSOR_REPLICA_ROUTING_KEY ?? ''
        }) : undefined
    };
}

function pipelineDestinations(env, segmentsOnly) {
    const destinations = {
        segmentsDestination: env.SEGMENTS_STOMP_DESTINATION || segmentsIngestDestination,
        decisionsDestination: env.DECISIONS_STOMP_DESTINATION,
        alertsDestination: env.ALERTS_STOMP_DESTINATION
    };
    if (env.STOMP_PREDECLARED_TOPOLOGY === 'true') {
        const required = ['SEGMENTS_STOMP_DESTINATION'];
        if (!segmentsOnly) { required.push('DECISIONS_STOMP_DESTINATION', 'ALERTS_STOMP_DESTINATION'); }
        for (const name of required) {
            if (!/^\/amq\/queue\/[^\s/]+$/u.test(env[name] ?? '')) {
                throw new Error(`${name} must select a predeclared /amq/queue/ destination`);
            }
        }
        if (new Set(required.map((name) => {return env[name]})).size !== required.length) {
            throw new Error('Predeclared segment, decision and alert destinations must be distinct');
        }
    }
    return destinations;
}

export function readDeploymentConfig(env) {
    const root = path.join(appRoot, '../..');
    const prefetch = Number(env.STOMP_PREFETCH || '128');
    if (!Number.isSafeInteger(prefetch) || prefetch < 1) {
        throw new Error('STOMP_PREFETCH must be a positive safe integer');
    }
    const dbPoolMax = milliseconds(env, 'SEGMENTS_DB_POOL_MAX', 10);
    const segmentsOnly = env.SINK_PIPELINES === 'segments';
    return {
        dbPoolMax,
        stomp: env.STOMP_URL,
        replicaBroker: env.HISTORY_REPLICA_AMQP_URL ?? env.HISTORY_AMQP_URL,
        postgres: env.POSTGRES_URL,
        postgresAdmin: env.POSTGRES_ADMIN_URL,
        migrationsMode: migrationMode(env.SUPERVISOR_MIGRATIONS),
        apiPort: parseInt(env.STATE_HTTP_PORT || env.INTERNAL_API_PORT || '8081', 10),
        apiToken: env.STATE_HTTP_TOKEN || env.INTERNAL_API_TOKEN,
        sinkDbProfile: env.SINK_DB_PROFILE === 'central' ? 'central' : 'edge',
        retentionEnabled: env.RETENTION_ENABLED === 'true',
        retentionDays: parseInt(env.RETENTION_DAYS || '30', 10),
        migrationsDir: path.join(root, 'db', 'migrations'),
        requestTimeoutMs: parseRequestTimeoutMs(env.REQUEST_TIMEOUT_MS),
        pipelines: env.COLLECTOR_MODE !== 'external' && env.SINK_PIPELINES !== 'false',
        segmentsOnly,
        pipeline: {
            acceptReplicaSegments: env.SINK_DB_PROFILE === 'central' || env.SEGMENT_REPLICA_WRITES === 'true',
            ...processorOutputs(env),
            phaseRepairMachines: env.SEGMENT_PHASE_REPAIR_MACHINES === undefined ? undefined : JSON.parse(env.SEGMENT_PHASE_REPAIR_MACHINES),
            phaseAnchors: phaseAnchors(env.CONTIGUOUS_PHASE_ANCHORS),
            repairHistoryOnStart: historyRepair(env.SEGMENT_REPAIR_HISTORY_ON_START),
            transactions: segmentTransactionConfig(env, dbPoolMax),
            maxMessageBytes: milliseconds(env, 'STOMP_MAX_MESSAGE_BYTES', 1048576),
            maxPendingBytes: milliseconds(env, 'STOMP_MAX_PENDING_BYTES', prefetch * 1048576),
            prefetch,
            acceptTimeoutMs: milliseconds(env, 'STOMP_ACCEPT_TIMEOUT_MS', 10000),
            stopTimeoutMs: milliseconds(env, 'STOMP_STOP_TIMEOUT_MS', 5000),
            deadLetter: env.SEGMENTS_DEAD_LETTER_ENABLED === 'true',
            size: parseInt(env.BATCH_SIZE || '50', 10),
            interval: parseInt(env.FLUSH_INTERVAL || '2', 10),
            threshold: parseInt(env.CIRCUIT_THRESHOLD || '5', 10),
            timeout: parseInt(env.CIRCUIT_TIMEOUT || '60', 10),
            poll: parseInt(env.POLL_INTERVAL || '5', 10),
            segmentWindow: parseInt(env.SEGMENT_WINDOW_SECONDS || '15', 10),
            ...pipelineDestinations(env, segmentsOnly),
            login: env.STOMP_LOGIN || 'guest',
            passcode: env.STOMP_PASSCODE || 'guest',
            host: env.STOMP_HOST || '/'
        }
    };
}

function startPipelines(cfg, pool, health, recipient) {
    const pipelines = [segmentPipeline(cfg.stomp, cfg.postgres, pool, cfg.pipeline, recipient)];
    if (!cfg.segmentsOnly) {
        pipelines.push(decisionPipeline(cfg.stomp, pool, cfg.pipeline), alertPipeline(cfg.stomp, pool, cfg.pipeline));
    }
    health.track(pipelines);
    return Promise.all(pipelines.map((pipeline) => { return pipeline.start(); }));
}

async function prepareDatabase(cfg, pool) {
    if (cfg.migrationsMode === 'verify') {
        await verifyMigrations(pool, cfg.migrationsDir, cfg.sinkDbProfile);
        return;
    }
    if (!cfg.postgresAdmin) {
        throw new Error('POSTGRES_ADMIN_URL is required for supervisor-sink database migrations');
    }
    const adminPool = holdClient(new pg.Pool({ connectionString: cfg.postgresAdmin }));
    try {
        await migrate(adminPool, cfg.migrationsDir, cfg.sinkDbProfile);
        await migratePrivileged(adminPool, cfg.migrationsDir, cfg.sinkDbProfile);
    } finally {
        await adminPool.end();
    }
}

function applySegmentPolicy(pipeline, policy, managed, health) {
    if (managed && policy) {
        for (const name of ['segmentsDestination', 'decisionsDestination', 'alertsDestination']) {
            if (Object.hasOwn(policy, name) && policy[name] !== pipeline[name]) {
                throw new Error('Segment policy cannot override managed STOMP destinations');
            }
        }
    }
    Object.assign(pipeline, policy, { onFatal(error) { health.fail(error); } });
}

/**
 * Wires STOMP pipelines, migrations, and state data access from env config.
 * HTTP binding uses edgeApi (metrics, checkpoint, retention).
 *
 * @param {NodeJS.ProcessEnv} [env] - process environment, defaults to process.env
 * @returns {object} sink runtime with pool, dataAccess, and run(httpServer?)
 */
export default function supervisorSink(env = process.env, options = {}) {
    const cfg = readDeploymentConfig(env);
    const health = ingestHealth(options);
    applySegmentPolicy(cfg.pipeline, options.segmentPolicy, env.STOMP_PREDECLARED_TOPOLOGY === 'true', health);
    if (cfg.pipeline.transactions.enabled) { cfg.pipeline.onBatch = segmentBatchStats(cfg.pipeline.transactions.statsIntervalMs); }
    const pool = holdClient(new pg.Pool({ connectionString: cfg.postgres, max: cfg.dbPoolMax }));
    const metricsEnabled = cfg.sinkDbProfile === 'edge';
    const data = stateDataFromPool(pool, { metricsEnabled, historyRetentionDays: Number(env.HISTORY_RETENTION_DAYS ?? 30),
        historyPolicy: options.historyPolicy, checkpointPolicy: options.checkpointPolicy });
    let recipient;
    function segments() {
        recipient ??= segmentRecipient(cfg.postgres,pool,cfg.pipeline);
        return recipient;
    }
    const state = options.stateData ? options.stateData(data, pool) : data;
    const replicaRelay = metricsEnabled && state.history && cfg.replicaBroker ? historyReplicaRelay(cfg.replicaBroker, pool) : undefined;
    const dataAccess = metricsEnabled ? {...state,...(replicaRelay && {history:replicaRelay.history(state.history)}),liveSegments:{
        revision(machine) { return segments().live.revision(machine); },
        apply(input) { return segments().live.apply(input); },
        ...(replicaRelay && {applyOutbox(input, replication) { return segments().live.applyOutbox(input, replication); }})
    }} : state;
    const localTelemetry = historyTelemetry(env, pool);
    return {
        health: () => {return health.status()},
        historyTelemetry: localTelemetry,
        historyReplicaRelay: replicaRelay,
        apiPort: cfg.apiPort,
        apiToken: cfg.apiToken,
        sinkDbProfile: cfg.sinkDbProfile,
        retentionEnabled: cfg.retentionEnabled,
        retentionDays: cfg.retentionDays,
        requestTimeoutMs: cfg.requestTimeoutMs,
        metricsEnabled,
        pool,
        dataAccess,
        async run(httpServer) {
            await prepareDatabase(cfg, pool);
            await localTelemetry?.start();
            replicaRelay?.start();
            if (cfg.pipelines) {
                await startPipelines(cfg, pool, health, segments());
            }
            health.started();
            if (httpServer) {
                httpServer.start();
            }
        }
    };
}
