import { collectorConsumerTasks } from './collectorSourcePlan.js';
import deploymentTemplate from '../../infrastructure/deploy/deploymentTemplate.js';
import { resolveCollection } from './namedCollection.js';

const batchOptions = { size: 50, interval: 2, threshold: 5, timeout: 60 };
const postgres = { $secret: 'POSTGRES_URL' };
const amqp = { $secret: 'AMQP_URL' };

function localReceivers(node, { routes, topics, devices, clientId, localState, preferences }) {
    const { operations, telemetry, stomp } = preferences;
    function localEvents(event) { return routes[event]?.localState || routes[event]?.to.includes(node); }
    return [
        topics.length && { id: 'mqtt', spec: { adapter: 'mqtt-pg-metrics', mqtt: { $secret: 'MQTT_URL' },
            postgres, devices, topic: topics.join(','), firstWins: true, options: { ...batchOptions, clientId } } },
        localEvents('operations') && operations?.enabled !== false && { id: 'operations', spec: { adapter: 'operation-sync', amqp,
            postgres, queue: operations?.queue ?? 'scada.operations.from-sensors', options: batchOptions } },
        ['segments', 'alerts', 'user_decisions'].some(localEvents) && { id: 'stomp', spec: { adapter: 'stomp-ingest',
            stomp: { $secret: 'STOMP_URL' }, postgres, config: { ...batchOptions, ...localState,
                prefetch: 128, repairHistoryOnStart: false, deadLetter: false, ...stomp } } },
        topics.length && telemetry?.enabled !== false && { id: 'amqp-metrics', spec: { adapter: 'amqp-pg-metrics', amqp,
            postgres, devices, queue: telemetry?.queue ?? 'scada.telemetry.ingest', firstWins: true, options: batchOptions } }
    ].filter(Boolean);
}

/** Build the ingress assignments for state owned by one node using collection and delivery. */
export function namedLocalConsumers(document, node, { generation = 1, wire, preferences = {} }) {
    const { objectOwners, delivery, readers } = resolveCollection(document);
    const paths = Object.keys(objectOwners).filter((path) => { return objectOwners[path] === node; });
    if (!paths.length || wire === undefined) { return []; }
    const targets = readers.flatMap(({ streams }) => { return streams; }).filter(({ id, path }) => {
        return delivery[id]?.to.includes(node) && paths.some((home) => { return path === home || path.startsWith(`${home}/`); });
    });
    const configuration = wire(paths, targets);
    return collectorConsumerTasks(localReceivers(node, { ...configuration, routes: delivery, preferences,
        localState: document.controlPlane.history?.sink?.segmentPolicy }), node, {}, generation);
}

function ownedPath(document, prefix, cluster) {
    const paths = Object.entries(document.objectOwners ?? {}).filter(([path, owner]) => {
        return owner === cluster && path.startsWith(prefix) && path.length > prefix.length;
    });
    if (paths.length > 1) { throw new TypeError(`Local consumer site ${cluster} owns multiple objects under ${prefix}`); }
    return paths[0]?.[0];
}

function withBatchDefaults(declarations, defaults) {
    const ids = new Set();
    return declarations.map(({ id, when, batchTarget, spec }) => {
        if (typeof id !== 'string' || !id || ids.has(id) || typeof spec?.adapter !== 'string' || !spec.adapter) {
            throw new TypeError('Invalid or duplicate consumer declaration');
        }
        ids.add(id);
        const configuration = batchTarget === undefined ? spec : {
            ...spec, [batchTarget]: { ...defaults, ...spec[batchTarget] }
        };
        return { id, when, spec: configuration };
    });
}

/** Resolve local task templates against the object and profile of their declared owner. */
export default function compileLocalConsumers(document, server, app, { generation = 1, bindings, validate } = {}) {
    const policy = document.controlPlane?.localConsumers;
    if (policy === undefined) { return []; }
    const { objectOwnerPrefix, consumers, batchDefaults = {} } = policy;
    if (typeof objectOwnerPrefix !== 'string' || !objectOwnerPrefix.endsWith('/') || !Array.isArray(consumers)) {
        throw new TypeError('Local consumers require an object owner prefix and declarations');
    }
    const cluster = server.id;
    const path = ownedPath(document, objectOwnerPrefix, cluster);
    if (!path) { return []; }
    const declarations = withBatchDefaults(consumers, batchDefaults);
    const context = { path, machine: path.slice(objectOwnerPrefix.length), cluster, server, app, document };
    const values = { ...context, ...bindings?.(context), ...deploymentTemplate(policy.bindings ?? {}, context) };
    validate?.(values);
    return collectorConsumerTasks(declarations, cluster, values, generation);
}
