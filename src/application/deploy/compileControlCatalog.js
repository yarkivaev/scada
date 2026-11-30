import expand from './expand.js';
import { versionedControlCatalog } from './controlPlan.js';
import { profileDefinitionFor } from './releaseNodes.js';

function readerPolicy(config, node, task, rows, { placement, pinned, oneCopy, matchesInput }) {
    const matched = rows.filter(({ from }) => { return from.includes('://'); }).filter((row) => { return matchesInput(task, row, node); });
    const policies = matched.map(({ name }) => { return config.inputs?.[name]; }).filter(Boolean);
    if (new Set(policies.map((policy) => { return JSON.stringify(policy); })).size > 1) {
        throw new TypeError('Conflicting replication policy for grouped reader');
    }
    const area = !policies[0] && (!pinned || oneCopy)
        ? placement.readPlacement(config, matched.map(({ name }) => { return name; }), node.id, config.nodes.map(({ id }) => { return id; }))
        : null;
    if (!policies[0] && oneCopy) {
        const preference = area?.preference ?? [node.id];
        return { copies: 1, cost: 1, eligibleNodes: preference, preference };
    }
    return placement.taskPlacement(policies[0] ?? area ?? {}, node, config, { task, pinned });
}

function nodeTasks(document, expanded, config, node, ports) {
    const server = expanded.servers.find(({ id }) => { return id === node.id; });
    const profile = profileDefinitionFor(expanded, server);
    const readers = ports.readers(document, node.id);
    const readerIds = new Set(readers.map(({ taskId }) => { return taskId; }));
    const tasks = ports.assignments(document, server, profile, readers);
    return tasks.map((task) => {
        const { taskId, spec, specVersion } = task;
        const local = !readerIds.has(taskId);
        const policy = local ? { copies: 1, cost: 1, eligibleNodes: [node.id], pinnedNode: node.id }
            : readerPolicy(config, node, task, server.fan_in, {
                placement: ports.placement, pinned: ports.pinned(spec), oneCopy: ports.oneCopy(spec),
                matchesInput: (item, row) => { return ports.matchesInput(document, item, row, node); }
            });
        return { taskId, spec: local ? ports.localSpec(spec, node.id) : ports.readerSpec(spec, node.id, config, document), specVersion, ...policy };
    });
}

/** Compile placement and task revisions while the application supplies protocol bindings. */
export default function compileControlCatalog(document, config, ports) {
    const expanded = expand(document);
    const known = new Set(expanded.servers.flatMap(({ fan_in: inputs = [] }) => { return inputs.map(({ name }) => { return name; }); }));
    for (const name of Object.keys(config.inputs ?? {})) {
        if (!known.has(name)) { throw new TypeError(`Unknown replication input ${name}`); }
    }
    const tasks = config.nodes.flatMap((node) => { return nodeTasks(document, expanded, config, node, ports); });
    return versionedControlCatalog({ version: config.version, controlEpoch: config.controlEpoch, nodes: config.nodes, tasks });
}

/** Match a portable device descriptor against an input endpoint. */
export function matchesDeviceInput(spec, from) {
    return Boolean(spec.config?.devices?.includes(from.replace('rtu://', 'rtu:').split('?')[0])
        || spec.source?.devices?.some(({ path }) => { return from.startsWith(`rtu://${path}:`); })
        || spec.source?.connections?.some(({ url }) => { return url === from; }));
}

export function controlSecretKey(prefix, node) {
    return `${prefix}_${node.replaceAll('-', '_').toUpperCase()}`;
}

/** Scope broker credential references to a single control node. */
export function scopeControlSecrets(value, owner, secrets = ['AMQP_URL', 'MQTT_URL']) {
    if (Array.isArray(value)) { return value.map((item) => { return scopeControlSecrets(item, owner, secrets); }); }
    if (!value || typeof value !== 'object') { return value; }
    if (secrets.includes(value.$secret)) { return { $secret: controlSecretKey(value.$secret, owner) }; }
    return Object.fromEntries(Object.entries(value).map(([key, item]) => { return [key, scopeControlSecrets(item, owner, secrets)]; }));
}
