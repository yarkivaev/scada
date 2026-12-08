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

export default function queueControl(config, { env = process.env, call, connect = rabbitmqQueueAccess, clock = Date.now } = {}) {
    const { node, vhost, statePrefix, brokers, revisionKeys, contracts, rules = [], prometheus, healthOptions, topologyAudit = [], allowWrites = false } = config;
    validate({ brokers, revisionKeys, contracts, rules, prometheus });
    validateRules(config, rules);
    const store = queueStore(call ?? clientFromEnv(env, 'QUEUE_ETCD'), statePrefix);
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
        allowWrites: allowWrites === true, detach: local.detach, attach: local.attach });
    function health() { return { ...monitor.health(), writesEnabled: allowWrites === true }; }
    return { tick: operations.tick, metrics() { return queueMetrics(monitor.health()); }, execute: queueCommands({ ...operations, health, audit: store.audit },
        { allowWrites: allowWrites === true }) };
}
