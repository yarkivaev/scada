import autonomousTopology, { topologyConfiguration } from './autonomousTopology.js';
import rabbitmqTopologyAccess from '../../infrastructure/management/rabbitmqTopologyAccess.js';
import { clientFromEnv } from './controlClient.js';
import queueStore from './queueStore.js';
import { matches } from './queueActionPlan.js';
import queueMonitor from './queueMonitor.js';
import queueOperations from './queueOperations.js';
import queueCommands from './queueCommands.js';
import queueContinuity from './queueContinuity.js';
import queueMetrics from './queueMetrics.js';
import rabbitmqQueueAccess from '../../infrastructure/management/rabbitmqQueueAccess.js';
import prometheusLoad from '../../infrastructure/management/prometheusLoad.js';

function sameScope(left, right) { return left.node === right.node && left.vhost === right.vhost; }

function validate({ brokers, revisionKeys, contracts, rules, prometheus }) {
    if (!Array.isArray(brokers) || !brokers.length || brokers.length > 8 || !Array.isArray(contracts)
        || !Array.isArray(revisionKeys) || !revisionKeys.length || revisionKeys.some((key) => { return typeof key !== 'string' || !key.startsWith('/'); })
        || rules.length > 12 || (rules.length > 0 && !prometheus)) {
        throw new Error('Invalid queue control configuration');
    }
    if (new Set(brokers.map(({ node, vhost }) => { return JSON.stringify([node, vhost]); })).size !== brokers.length) {
        throw new Error('Duplicate queue broker scope');
    }
}

function declared(contracts, config, binding, types) {
    return binding && contracts.some((contract) => {
        return sameScope(contract, config) && contract.queue === binding.queue && types.includes(contract.type) && contract.owner
            && contract.bindings?.some((link) => { return matches({ ...link, queue: contract.queue }, binding); });
    });
}

function validateRules(config, rules) {
    const { contracts } = config;
    if (!rules.every(({ binding, replacement }) => {
        return declared(contracts, config, binding, ['consumer']) && declared(contracts, config, replacement, ['consumer', 'shovel']);
    })) {
        throw new Error('Queue action rules need declared owners and exact binding contracts');
    }
}

function passwordFor(broker, env) {
    const password = broker.passwordEnv && env[broker.passwordEnv];
    if (broker.passwordEnv && !password) { throw new Error('Queue broker credential unavailable'); }
    return password || undefined;
}

function monitoring(config, env, clock) {
    return queueContinuity(async (expression) => {
        if (!config) { return []; }
        const { sample } = prometheusLoad({ ...config, metrics: [{ name: 'queue-continuity', query: expression }] }, env);
        return (await sample()).map(({ value }) => { return { value: [clock() / 1000, String(value)] }; });
    }, { clock });
}

function topologyRuntime(config, { store, env, topologyConnect, clock }) {
    const { topology, statePrefix, vhost, brokers, rules = [], allowWrites, prometheus, revisionKeys } = config;
    if (!topology) { return null; }
    const settings = topologyConfiguration(topology, statePrefix, vhost);
    if (rules.length || (!prometheus && (settings.parameterRetirements?.length || settings.bindingFreezes?.length
        || settings.retirements.some((rule) => { return !rule.isolated; })))) {
        throw new Error('Topology lifecycle requires a single writer and retirement proof sources');
    }
    const broker = brokers.find((scope) => { return sameScope(scope, config); });
    if (!broker) { throw new Error('Queue control requires a local broker scope'); }
    const amqpUrl = topology.archiveUrlEnv && env[topology.archiveUrlEnv];
    if (allowWrites === true && settings.retirements.length && !amqpUrl) {
        throw new Error('Retirement requires a scoped archive transport');
    }
    // Retirements must inspect Shovel references before moving or deleting messages.
    const adapter = topologyConnect({ ...broker, password: passwordFor(broker, env), amqpUrl,
        inspectParameters: settings.retirements.length > 0 || settings.desired.parameters.length > 0 || Boolean(settings.parameterRetirements?.length || settings.bindingFreezes?.length) });
    const scope = { node: config.node, vhost, broker: broker.url, username: broker.username, statePrefix, revisionKeys, prometheus: prometheus?.url };
    return autonomousTopology({ config: { ...settings, scope }, store, revisionKeys, adapter, allowWrites: allowWrites === true,
        continuity: monitoring(prometheus, env, clock), clock });
}

function topologyCommands(topology, operations, store) {
    if (!topology) { return operations; }
    return {
        ...operations, approve: topology.approve, cancel: topology.cancel, resolve: topology.resolve,
        async status(id) {
            const { state } = await store.read();
            if (id) { return state.topologyPlan?.id === id ? state.topologyPlan : operations.status(id); }
            return { ...await operations.status(), topologyPlan: state.topologyPlan ?? null };
        }
    };
}

export default function queueControl(config, { env = process.env, call, connect = rabbitmqQueueAccess, topologyConnect = rabbitmqTopologyAccess, clock = Date.now } = {}) {
    const { node, vhost, statePrefix, brokers, revisionKeys, contracts, rules = [], prometheus, healthOptions, topologyAudit = [], allowWrites = false } = config;
    validate({ brokers, revisionKeys, contracts, rules, prometheus });
    validateRules(config, rules);
    const store = queueStore(call ?? clientFromEnv(env, 'QUEUE_ETCD'), statePrefix);
    const topology = topologyRuntime(config, { store, env, topologyConnect, clock });
    const samples = brokers.map((broker) => {
        const write = allowWrites === true && sameScope(broker, config);
        return { ...connect({ ...broker, write, auditReferences: topologyAudit.length > 0, password: passwordFor(broker, env) }), node: broker.node, vhost: broker.vhost };
    });
    const local = samples.find((sample) => { return sameScope(sample, config); });
    if (!local) { throw new Error('Queue control requires a local broker scope'); }
    const monitor = queueMonitor({ node, vhost, contracts, rules, samples, healthOptions, clock, topologyAudit,
        configuration: { node, vhost, contracts, rules, ...(topologyAudit.length && { topologyAudit }) },
        witness() { return store.witness(revisionKeys); }, continuity: monitoring(prometheus, env, clock) });
    const operations = queueOperations({ store, node, rules, observe: monitor.observe, now: clock,
        allowWrites: allowWrites === true, detach: local.detach, attach: local.attach,
        defaultMode: topology && allowWrites === true ? 'autonomous' : 'observe' });
    function health() {
        return { ...monitor.health(), writesEnabled: allowWrites === true, ...(topology && { topologyLifecycle: topology.health() }) };
    }
    async function tick() {
        if (!topology) { await operations.tick(); return; }
        await monitor.observe({ record: true });
        await topology.tick();
    }
    return { tick, metrics() { return queueMetrics(monitor.health()); },
        execute: queueCommands({ ...topologyCommands(topology, operations, store), health, audit: store.audit }, { allowWrites: allowWrites === true }) };
}
