import { isIP } from 'node:net';
import { deploymentResources } from './controlPlan.js';

const voteCounts = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven'];

export function migrationMode(value = 'verify') {
    if (!['apply', 'verify'].includes(value)) { throw new TypeError('Invalid history receiver migration mode'); }
    return value;
}

function modes(config) {
    for (const key of ['agentResources', 'memberResources', 'controllerResources', 'historyResources']) {
        deploymentResources(config[key]);
    }
    for (const key of ['controllerEnabled', 'historyEnabled']) {
        if (config[key] !== undefined && typeof config[key] !== 'boolean') { throw new TypeError(`Invalid ${key}`); }
    }
    if (!Number.isSafeInteger(config.writerEpoch) || config.writerEpoch < 1) {
        throw new TypeError(`Writer epoch must be positive, message ${config.writerEpoch}`);
    }
    config.receiverMigrationsMode = migrationMode(config.receiverMigrationsMode);
}

function memberBudget({ voter, etcd }) {
    if (etcd === undefined) { return; }
    if (!voter || !etcd || typeof etcd !== 'object' || Array.isArray(etcd)) {
        throw new TypeError('Invalid etcd voter settings');
    }
    deploymentResources(etcd.resources);
    for (const [key, value] of Object.entries(etcd)) {
        if (key !== 'resources' && (!['goMemoryLimitMiB', 'goMaxProcs', 'snapshotCount'].includes(key)
            || !Number.isSafeInteger(value) || value < 1 || value > 2147483647)) {
            throw new TypeError('Invalid etcd runtime setting');
        }
    }
}

function resolveNode(node, servers, policy, port) {
    memberBudget(node);
    const api = servers.find(({ id }) => { return id === node.id; })?.api ?? [];
    const addressApi = api.find(({ id }) => { return id === policy.addressApi; });
    const address = addressApi ? new URL(addressApi.url).hostname : node.address;
    const broker = api.find(({ id }) => { return id === policy.brokerApi; });
    const host = isIP(address) === 6 ? `[${address}]` : address;
    return { ...node, address, brokerEndpoint: broker?.url ?? `amqp://${host}:${port}` };
}

function membership(nodes, { voterCount, requiredVoters = [], nodePattern = '^[a-z0-9-]+$', addressPattern = '^[a-z0-9.:-]+$' }) {
    if (nodes?.some(({ voter }) => { return typeof voter !== 'boolean'; })) { throw new TypeError('Boolean voter flags required'); }
    const voters = (nodes ?? []).filter(({ voter }) => { return voter; });
    if (!nodes || (voterCount !== undefined && voters.length !== voterCount)) {
        throw new TypeError(voterCount === undefined ? 'Missing etcd members' : `Exactly ${voteCounts[voterCount] ?? voterCount} etcd voters required`);
    }
    const ids = nodes.map(({ id }) => { return id; });
    if (new Set(ids).size !== ids.length || !requiredVoters.every((id) => { return voters.some((node) => { return node.id === id; }); })) {
        throw new TypeError('Invalid edge membership');
    }
    const nodeId = new RegExp(nodePattern, 'u');
    const host = new RegExp(addressPattern, 'u');
    nodes.forEach(({ id, address, capacity }) => {
        if (!nodeId.test(id) || typeof address !== 'string' || !host.test(address) || !Number.isSafeInteger(capacity) || capacity < 1) {
            throw new TypeError('Invalid edge node');
        }
    });
}

/** Resolve control members and validate a site's declared quorum constraints. */
export default function controlPlaneConfiguration(raw, servers, policy) {
    const config = raw && { ...raw, nodes: raw.nodes?.map((node) => { return resolveNode(node, servers, policy, raw.brokerService?.nodePort); }) };
    membership(config?.nodes, policy);
    modes(config);
    if (!Number.isSafeInteger(config.version) || config.version < 1 || !Number.isSafeInteger(config.defaultCopies)
        || config.defaultCopies < 1 || config.defaultCopies > config.nodes.length) {
        throw new TypeError('Invalid control catalog version or copies');
    }
    return config;
}
