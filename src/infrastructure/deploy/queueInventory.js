function checkOwnership({ queues, unbound, retireEmpty, subscriptions, preserve }) {
    const names = new Set(queues.map(({ name }) => { return name; }));
    if (new Set(unbound).size !== unbound.length || unbound.some(name => { return !names.has(name); })) {
        throw new Error('Unbound edge queues must have retained declarations');
    }
    const owned = [...names, ...retireEmpty, ...preserve];
    const overlap = subscriptions.some(({ queue, queuePattern }) => {
        const pattern = queuePattern && new RegExp(queuePattern, 'u');
        return owned.some(name => { return name === queue || pattern && pattern.test(name); });
    });
    if (overlap || new Set(owned).size !== queues.length + retireEmpty.length + preserve.length) {
        throw new Error('Overlapping edge queue ownership');
    }
    return names;
}

/**
 * Combine [source, queue, routingKey, arguments?] routes and typed queue
 * topologies for one broker. Only the declared queues own their bindings.
 * Other writers retain their queues via preserve. Subscriptions are excluded.
 */
export function compileQueueInventory({ node, vhost, queues: declarations, bindings: routes, extensions = [],
    retireEmpty = [], unbound = [], subscriptions = [], preserve = [], superseded = [] }) {
    const queues = [...declarations, ...extensions.flatMap(part => { return part.queues ?? []; })].map(item => {
        const queue = typeof item === 'string' ? { name: item } : item;
        return { vhost, durable: true, auto_delete: false, arguments: {}, ...queue };
    });
    const names = checkOwnership({ queues, unbound, retireEmpty, subscriptions, preserve });
    const bindings = routes.map(([source, destination, routingKey, args = {}]) => {
        if (!names.has(destination)) { throw new Error('Unknown edge queue binding destination'); }
        return { vhost, source, destination, destination_type: 'queue', routing_key: routingKey, arguments: args };
    });
    const exchanges = extensions.flatMap(part => { return part.exchanges ?? []; }).map(item => { return { vhost, ...item }; });
    const direct = extensions.flatMap(part => { return part.bindings ?? []; }).map(item => { return { vhost, ...item }; });
    if ([...queues, ...exchanges, ...direct].some(item => { return item.vhost !== vhost; })) {
        throw new Error('Cross-vhost declaration in queue inventory');
    }
    if (direct.some(item => { return (item.destination_type ?? 'queue') !== 'queue' || !names.has(item.destination); })) {
        throw new Error('Expected a declared queue destination');
    }
    return { node, vhost, queues, exchanges, bindings: [...bindings, ...direct].filter(item => {
        return !unbound.includes(item.destination);
    }), retireEmpty, unbound, subscriptions, preserve, superseded };
}

function referenced(parameters, names, keys) {
    return parameters.some(({ value }) => { return keys.some(key => { return names.has(value?.[key]); }); });
}

const queueKeys = ['src-queue', 'dest-queue', 'dest-exchange-key'];

function removeObsolete(topology, { policies, retirements }) {
    const { desired } = topology;
    if (policies) {
        desired.policies = (desired.policies ?? []).filter(item => { return !policies.includes(item.name); });
    }
    if (topology.retirements && retirements) {
        topology.retirements = topology.retirements.filter(item => {
            return !retirements.some(pair => { return pair.queue === item.queue && pair.archive === item.archive; });
        });
    }
}

function managedCopy(settings, plan) {
    if (!settings.allowWrites || settings.node !== plan.node || settings.vhost !== plan.vhost || !settings.topology?.desiredKey) {
        throw new Error('Expected a managed production broker');
    }
    return structuredClone(settings);
}

/** Return a copy of the desired state. No broker connection or deletion takes place. */
export function retireQueueResources(settings, plan, obsolete = {}) {
    const retired = new Set(plan.retireEmpty);
    const exchanges = new Set(obsolete.exchanges);
    const next = managedCopy(settings, plan);
    const { desired } = next.topology;
    if (referenced(desired.parameters, retired, queueKeys) ||
        next.topology.bindingFreezes?.some(({ queue }) => { return retired.has(queue); })) {
        throw new Error('Active edge topology conflicts with the inventory plan');
    }
    removeObsolete(next.topology, obsolete);
    desired.queues = desired.queues.filter(item => { return !retired.has(item.name); });
    desired.bindings = desired.bindings.filter(item => { return item.destination_type === 'exchange' || !retired.has(item.destination); });
    if (desired.bindings.some(item => { return exchanges.has(item.source) || exchanges.has(item.destination); }) ||
        referenced(desired.parameters, exchanges, ['src-exchange', 'dest-exchange']) ||
        next.topology.retirements?.some(item => { return retired.has(item.queue) || retired.has(item.archive); })) {
        throw new Error('Retired resource is still referenced');
    }
    desired.exchanges = desired.exchanges.filter(item => { return !exchanges.has(item.name); });
    if (next.contracts) { next.contracts = next.contracts.filter(item => { return !retired.has(item.queue); }); }
    return next;
}

function mergeContracts(plan, previous, preserve) {
    const existing = new Map(previous.map(contract => { return [contract.queue, contract]; }));
    // Existing contracts can carry additional ownership fields. Preserve absent
    // binding arguments instead of normalizing them to empty objects on replay.
    const contracts = plan.queues.map(({ name: queue }) => {
        const old = plan.unbound.includes(queue) ? undefined : existing.get(queue);
        const bindings = plan.bindings.filter(item => { return item.destination === queue; })
            .map(item => { return { source: item.source, key: item.routing_key, arguments: item.arguments }; });
        return { node: plan.node, vhost: plan.vhost, queue, type: 'unclassified', ...old, bindings };
    });
    return [...contracts, ...previous.filter(({ queue }) => { return preserve.has(queue); })];
}

function keepBinding(item, preserve, superseded) {
    return item.destination_type === 'exchange' || preserve.has(item.destination) && !superseded.some(binding => {
        return binding.source === item.source && binding.destination === item.destination && binding.routing_key === item.routing_key;
    });
}

/** Replace owned queues while leaving separately managed queues and their contracts intact. */
export function applyQueueInventory(settings, plan, obsolete) {
    const next = retireQueueResources(settings, plan, obsolete);
    const { desired } = next.topology;
    const preserve = new Set(plan.preserve);
    const known = new Set([...plan.queues.map(({ name }) => { return name; }), ...preserve]);
    if (desired.queues.some(({ name }) => { return !known.has(name); }) ||
        referenced(desired.parameters, new Set(plan.unbound), queueKeys)) {
        throw new Error('Active edge topology conflicts with the inventory plan');
    }
    const exchanges = new Set(desired.exchanges.map(({ name }) => { return name; }));
    const retained = desired.bindings.filter(binding => { return keepBinding(binding, preserve, plan.superseded); });
    desired.exchanges.push(...plan.exchanges.filter(({ name }) => { return !exchanges.has(name); }));
    desired.queues = [...plan.queues, ...desired.queues.filter(({ name }) => { return preserve.has(name); })];
    desired.bindings = [...retained, ...plan.bindings];
    next.contracts = mergeContracts(plan, next.contracts ?? [], preserve);
    return next;
}
