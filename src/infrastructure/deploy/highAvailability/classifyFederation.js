function upstream(peer, uri, mesh) {
    return { vhost: '/', component: 'federation-upstream', name: `${mesh.upstreamPrefix}${peer}`,
        value: { uri, 'ack-mode': 'on-confirm', 'max-hops': 1 } };
}

function policy(mesh) {
    const pattern = mesh.meshExchange.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
    return { vhost: '/', name: mesh.policy, pattern: `^${pattern}$`, 'apply-to': 'exchanges',
        definition: { 'federation-upstream-set': 'all' }, priority: 0 };
}

function durable(name) {
    return { vhost: '/', name, durable: true, 'auto_delete': false, arguments: {} };
}

function binding(source, destination, type, key) {
    return { source, vhost: '/', destination, 'destination_type': type, 'routing_key': key, arguments: {} };
}

function bindings(nodeId, { groups, queueGroups, keys, mesh, withQueues }) {
    const local = new Set(groups.filter((group) => {
        return (group.home ?? group.preference[0]) === nodeId || (mesh.originCopies ?? []).includes(nodeId);
    }).flatMap((group) => { return group.keys ?? []; }));
    return [
        ...[...local].map((key) => { return binding(mesh.exchange, mesh.meshExchange, 'exchange', key); }),
        ...(withQueues ? keys.map((key) => { return binding(mesh.meshExchange, mesh.sharedQueue, 'queue', key); }) : []),
        ...queueGroups.flatMap((group) => {
            return (group.keys ?? []).map((key) => { return binding(mesh.meshExchange, mesh.groupQueuePrefix + group.id, 'queue', key); });
        }),
        ...keys.filter((key) => { return !local.has(key); }).map((key) => {
            return binding(mesh.meshExchange, mesh.exchange, 'exchange', key);
        })
    ];
}

/** Broker mesh for every declared group, with a local feed for remote keys. */
export function classifierFederation(nodeId, endpoints, { groups, mesh }) {
    const peers = Object.keys(endpoints).filter((id) => { return id !== nodeId && endpoints[id]; });
    const keys = [...new Set(groups.flatMap((group) => { return group.keys ?? []; }))];
    const withQueues = !mesh.exchangeOnlyNodes?.includes(nodeId);
    const queueGroups = withQueues ? groups.filter(({ preference }) => {
        return mesh.groupQueuePlacement !== 'eligible' || preference.includes(nodeId);
    }) : [];
    return {
        parameters: peers.map((peer) => { return upstream(peer, endpoints[peer], mesh); }),
        policies: peers.length ? [policy(mesh)] : [],
        exchanges: keys.length ? [{ ...durable(mesh.meshExchange), type: 'topic' }] : [],
        queues: keys.length && withQueues ? [durable(mesh.sharedQueue), ...queueGroups.map((group) => {
            return durable(mesh.groupQueuePrefix + group.id);
        })] : [],
        bindings: bindings(nodeId, { groups, queueGroups, keys, mesh, withQueues })
    };
}

/** Limit pruning to the declared mesh's upstreams and policy. */
export function federationOwnership({ mesh }) {
    return {
        ownsUpstream(row) { return row.name.startsWith(mesh.upstreamPrefix); },
        ownsPolicy(row) { return row.name === mesh.policy; }
    };
}
