import { expandProfiles } from '../../application/deploy/expandProfiles.js';
import { profileFor } from '../../application/deploy/releaseNodes.js';
import readDeploymentDocument from '../../application/deploy/readDeploymentDocument.js';
import centralTelemetryPolicy, { centralTelemetryVersion, normalizeCentralPolicy } from '../ingest/telemetry/centralPolicy.js';

const policyRuntime = { centralTelemetryPolicy, centralTelemetryVersion };
const metricsAdapters = new Set(['amqp-metrics', 'mqtt-metrics', 'amqp-pg-metrics', 'mqtt-pg-metrics', 'silent-streams']);

export function centralTelemetryValues(document) {
    if (Object.hasOwn(document, 'centralTelemetry')) { return normalizeCentralPolicy(document.centralTelemetry); }
    const profiles = expandProfiles(document.profiles ?? {});
    const stores = (document.servers ?? []).filter(({ profile }) => { return profile?.id && profiles[profile.id]; }).map((server) => {
        return profileFor({ ...document, profiles }, server).modules?.telemetry_store;
    }).filter((store) => { return store?.policy && store.enabled !== false; });
    const store = stores[0] ?? profiles.archive?.modules?.telemetry_store;
    if (stores.length > 1) { throw new TypeError('Central telemetry policy requires a single archive store'); }
    return normalizeCentralPolicy(store?.policy ? { enabled: store.enabled, ...store.policy } : undefined);
}

export function centralTelemetryChartEnv(document, file, previous = []) {
    const value = JSON.stringify(centralTelemetryValues(document));
    return [...previous.filter(({ name }) => { return !['CENTRAL_TELEMETRY_POLICY', 'CENTRAL_TELEMETRY_DSL'].includes(name); }),
        { name: 'CENTRAL_TELEMETRY_POLICY', value }, { name: 'CENTRAL_TELEMETRY_DSL', value: file }];
}

function checkRuntime(policy, runtime) {
    if (runtime.centralTelemetryVersion !== centralTelemetryVersion || typeof runtime.centralTelemetryPolicy !== 'function') {
        throw new TypeError(`Matching central telemetry runtime version ${centralTelemetryVersion} is required`);
    }
    runtime.centralTelemetryPolicy(policy);
}

/** Resolve the declared archive policy before opening any telemetry consumers. */
export function centralTelemetryEnvironment(env, { file, runtime = policyRuntime } = {}) {
    if (env.SINK_DB_PROFILE !== undefined && env.SINK_DB_PROFILE !== 'central') {
        throw new TypeError('Central telemetry requires the central database profile');
    }
    const policy = centralTelemetryValues(readDeploymentDocument(env.CENTRAL_TELEMETRY_DSL ?? file));
    const serialized = JSON.stringify(policy);
    if (env.CENTRAL_TELEMETRY_POLICY && JSON.stringify(normalizeCentralPolicy(JSON.parse(env.CENTRAL_TELEMETRY_POLICY))) !== serialized) {
        throw new TypeError('Environment telemetry policy disagrees with the DSL');
    }
    checkRuntime(policy, runtime);
    return { ...env, SINK_DB_PROFILE: 'central', CENTRAL_TELEMETRY_POLICY: serialized };
}

/** Apply the archive's canonical admission policy to external ClickHouse telemetry writers. */
export function centralTelemetryTasks(tasks, document, runtime = policyRuntime) {
    return tasks.map((task) => {
        const { spec } = task;
        if ((!spec.clickhouse && !spec.clickhouseUrl) || !metricsAdapters.has(spec.adapter)) { return task; }
        const telemetryPolicy = centralTelemetryValues(document);
        checkRuntime(telemetryPolicy, runtime);
        if (spec.telemetryPolicy && JSON.stringify(normalizeCentralPolicy(spec.telemetryPolicy)) !== JSON.stringify(telemetryPolicy)) {
            throw new TypeError('Collector telemetry policy disagrees with the DSL');
        }
        if (spec.table && spec.table !== 'scada.metrics') { throw new TypeError('Central telemetry executor requires the canonical metrics table'); }
        return { ...task, spec: { ...spec, telemetryPolicy, telemetryAmqp: spec.telemetryAmqp ?? { $secret: 'AMQP_URL' }, table: 'scada.metrics' } };
    });
}
