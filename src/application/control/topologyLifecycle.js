import { createHash } from 'node:crypto';

function canonical(data) {
    if (Array.isArray(data)) { return data.map(canonical); }
    if (data && typeof data === 'object') {
        return Object.fromEntries(Object.entries(data).sort(([a], [b]) => { return a.localeCompare(b); })
            .map(([key, value]) => { return [key, canonical(value)]; }));
    }
    return data;
}

export function topologyDigest(data) {
    return createHash('sha256').update(JSON.stringify(canonical(data))).digest('hex');
}

export function parameterDigest({ component, name, value }) { return topologyDigest({ component, name, value }); }

function equal(actual, expected) {
    return JSON.stringify(canonical(actual)) === JSON.stringify(canonical(expected));
}

function hasFields(actual, expected) {
    return Object.entries(expected).every(([key, value]) => { return key === 'vhost' || equal(actual[key], value); });
}

function bindingKey({ source, destination, destination_type: type, routing_key: routingKey, arguments: args }) {
    return topologyDigest([source, destination, type ?? 'queue', routingKey, args ?? {}]);
}

const resources = [['exchanges', 'exchange'], ['queues', 'queue'], ['bindings', 'binding'],
    ['parameters', 'parameter'], ['policies', 'policy']];

function changesFor(desired, live, list, resource) {
    return desired[list].flatMap((item) => {
        if (resource === 'binding') {
            return live[list].some((binding) => { return bindingKey(binding) === bindingKey(item); }) ? []
                : [{ action: 'bind', resource, item }];
        }
        const previous = live[list].find((row) => { return row.name === item.name && row.component === item.component; });
        if (!previous || (!['queue', 'exchange'].includes(resource) && !hasFields(previous, item))) {
            return [{ action: 'put', resource, item }];
        }
        return hasFields(previous, item) ? [] : [{ action: 'conflict', resource, name: item.name }];
    });
}

function countKnown(count) { return Number.isSafeInteger(count) && count >= 0; }

export function idleFreezeQueue(queue) {
    return queue.type === 'classic' && queue.durable === true && queue.auto_delete === false && queue.exclusive !== true
        && countKnown(queue.messages_ready) && queue.messages_unacknowledged === 0 && queue.consumers === 0;
}

export function freezeBindingsDigest(bindings) {
    return topologyDigest(bindings.filter(({ source }) => { return Boolean(source); })
        .map((binding) => { return topologyDigest([bindingKey(binding), binding.properties_key]); }).sort());
}

function archiveDefinition(name) { return { name, durable: true, auto_delete: false, arguments: {} }; }

export function exactArchiveExchange(exchange, name) {
    return Boolean(exchange && hasFields(exchange, { ...archiveDefinition(name), type: 'direct', internal: false })
        && !exchange.policy && !exchange.operator_policy
        && !Object.keys(exchange.effective_policy_definition ?? {}).length);
}

export function exactArchiveBindings(bindings, exchange, archive) {
    return Array.isArray(bindings) && bindings.length === 1 && bindings[0] && hasFields(bindings[0], {
        source: exchange, destination: archive, destination_type: 'queue', routing_key: archive, arguments: {}
    });
}

export function predeclaredArchive(desired, archive, exchange) {
    return typeof exchange === 'string' && /^[a-z0-9][a-z0-9_.-]*$/iu.test(exchange) && !exchange.startsWith('amq.')
        && desired.exchanges.some((row) => { return exactArchiveExchange(row, exchange); })
        && desired.queues.some((row) => { return hasFields(row, archiveDefinition(archive)); })
        && exactArchiveBindings(desired.bindings.filter(({ source }) => { return source === exchange; }), exchange, archive);
}

function archiveProblem(archive, definition) {
    if (!hasFields(archive, definition) || archive.consumers !== 0 || archive.messages_unacknowledged !== 0) {
        return true;
    }
    return Boolean(archive.policy || archive.operator_policy);
}

function retireQueue(live, { queue, archive, archiveExchange }, current) {
    const route = live.bindings.find(({ source, destination_type: type, destination }) => {
        return source && type === 'queue' && destination === queue;
    });
    const target = live.queues.find(({ name }) => { return name === archive; });
    const definition = archiveDefinition(archive);
    if (target && archiveProblem(target, definition)) { return { queue, blocked: 'archive-unsafe' }; }
    if (!target && (current.messages_ready > 0 || route)) {
        return { operation: { action: 'put', resource: 'queue', item: definition } };
    }
    if (route?.properties_key) { return { operation: { action: 'unbind', resource: 'binding', item: route } }; }
    if (route) { return { queue, blocked: 'binding-identity-missing' }; }
    if (current.messages_ready > 0) {
        return { operation: { action: 'archive', resource: 'queue', name: queue, archive, ...(archiveExchange && { archiveExchange }) } };
    }
    return { operation: { action: 'delete-empty', resource: 'queue', name: queue } };
}

function retirementRoutes(desired, live, rule) {
    const replacements = rule.replacements ?? [];
    const obsolete = new Set((rule.obsoleteBindings ?? []).map(bindingKey));
    if (desired.bindings.some((binding) => { return obsolete.has(bindingKey(binding)); })) { return false; }
    const inbound = live.bindings.filter(({ source, destination_type: type, destination }) => {
        return source && type === 'queue' && destination === rule.queue;
    });
    return replacements.every((binding) => {
        return binding.destination !== rule.queue && desired.bindings.some((item) => { return bindingKey(item) === bindingKey(binding); })
            && live.bindings.some((item) => { return bindingKey(item) === bindingKey(binding); });
    }) && inbound.every((binding) => {
        return obsolete.has(bindingKey(binding)) || replacements.some((replacement) => {
            return bindingKey({ ...binding, destination: replacement.destination }) === bindingKey(replacement);
        });
    });
}

function retirement(desired, live, rule, canRetire) {
    const { queue } = rule;
    const current = live.queues.find(({ name }) => { return name === queue; });
    if (!current) { return {}; }
    if (current.type !== 'classic') { return { queue, blocked: 'unsupported-queue-type' }; }
    if (desired.queues.some(({ name }) => { return name === queue; })) { return { queue, blocked: 'declared' }; }
    if (current.consumers !== 0 || current.messages_unacknowledged !== 0 || !countKnown(current.messages_ready)) {
        return { queue, blocked: 'active-or-unknown' };
    }
    if (!retirementRoutes(desired, live, rule) || !canRetire(rule, live)) { return { queue, blocked: 'route-unverified' }; }
    if (rule.archiveExchange && !predeclaredArchive(live, rule.archive, rule.archiveExchange)) {
        return { queue, blocked: 'archive-route-unverified' };
    }
    return retireQueue(live, rule, current);
}

export function validBindingFreeze(rule, { desired, retirements, vhost, gates }) {
    const { queue, bindings, proofs, isolated } = rule ?? {};
    return isolated === undefined && typeof queue === 'string' && queue.length > 0 && Array.isArray(bindings) && bindings.length > 0
        && bindings.every((row) => {
            return row?.destination === queue && row.destination_type === 'queue' && typeof row.source === 'string'
                && row.source.length > 0 && typeof row.routing_key === 'string' && (row.vhost === undefined || row.vhost === vhost)
                && (row.arguments === undefined || (row.arguments && typeof row.arguments === 'object' && !Array.isArray(row.arguments)));
        }) && new Set(bindings.map(bindingKey)).size === bindings.length && gates.every((phase) => {
            return typeof proofs?.[phase]?.valid === 'string' && Boolean(proofs[phase].valid)
                && typeof proofs[phase].timestamp === 'string' && Boolean(proofs[phase].timestamp);
        }) && !desired.queues.some(({ name }) => { return name === queue; }) && !desired.bindings.some((row) => {
            return row.destination === queue && (row.destination_type ?? 'queue') === 'queue';
        }) && !retirements.some((item) => { return [item.queue, item.archive].includes(queue); });
}

function bindingFreeze(live, rule, canFreeze) {
    const { queue, bindings } = rule;
    const current = live.queues.find(({ name }) => { return name === queue; });
    const inbound = live.bindings.filter(({ source, destination_type: type, destination }) => {
        return source && type === 'queue' && destination === queue;
    });
    if (!current || !inbound.length) { return {}; }
    if (!idleFreezeQueue(current)) { return { queue, blocked: 'active-or-unknown' }; }
    const allowed = new Set(bindings.map(bindingKey));
    if (!inbound.every((binding) => { return allowed.has(bindingKey(binding)) && binding.properties_key; })
        || !canFreeze(rule, live)) { return { queue, blocked: 'route-unverified' }; }
    return { operation: { action: 'freeze-binding', resource: 'binding', item: inbound[0],
        bindingsDigest: freezeBindingsDigest(inbound), ruleDigest: topologyDigest(rule) } };
}

function parameterRetirement(desired, live, rule, canRetire) {
    const { component, name, digest } = rule;
    function match(row) { return row.component === component && row.name === name; }
    const current = live.parameters.find(match);
    if (!current) { return {}; }
    if (desired.parameters.some(match) || parameterDigest(current) !== digest || !canRetire(rule)) {
        return { name, resource: 'parameter', blocked: 'parameter-retirement-unverified' };
    }
    return { operation: { action: 'delete-parameter', resource: 'parameter', item: { component, name }, digest } };
}

export function planTopology(desired, live, { retirements = [], canRetire = () => { return false; },
    bindingFreezes = [], canFreeze = () => { return false; },
    parameterRetirements = [], canRetireParameter = () => { return false; } } = {}) {
    const differences = resources.flatMap(([list, resource]) => { return changesFor(desired, live, list, resource); });
    const blockers = differences.filter(({ action }) => { return action === 'conflict'; });
    if (blockers.length) { return { operation: null, blockers }; }
    if (differences.length) { return { operation: differences[0], blockers: [] }; }
    const actions = [...bindingFreezes.map((rule) => { return bindingFreeze(live, rule, canFreeze); }),
        ...retirements.map((rule) => { return retirement(desired, live, rule, canRetire); }),
        ...parameterRetirements.map((rule) => { return parameterRetirement(desired, live, rule, canRetireParameter); })];
    const operation = actions.find((row) => { return row.operation; })?.operation ?? null;
    return { operation, blockers: actions.filter((row) => { return row.blocked; }) };
}
