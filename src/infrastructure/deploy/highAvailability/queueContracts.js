import { z } from 'zod';

const name = z.string().min(1);
const queue = z.object({ node: name, vhost: name, queue: name });
const placement = z.discriminatedUnion('type', [
    queue.extend({ type: z.literal('consumer'), owner: name }),
    queue.extend({ type: z.literal('shovel'), owner: name, shovel: name, target: queue })
]);
const reservation = queue.extend({
    owner: name, recovery: name, onLimit: z.literal('degrade'),
    maxBytes: z.int().positive().optional(), maxAgeMs: z.int().positive().optional()
}).refine(({ maxBytes, maxAgeMs }) => { return maxBytes !== undefined || maxAgeMs !== undefined; }, 'Reserve requires a storage limit');

export function queueIdentity(row) {
    const { node, vhost, queue: key } = row;
    return JSON.stringify([node, vhost, key]);
}

function insert(rows, key, value) {
    if (rows.has(key)) { throw new Error(`Duplicate queue declaration ${key}`); }
    rows.set(key, value);
}

function bindingsFor(bindings, vhost, destination) {
    return bindings.filter((row) => {
        return (row.vhost ?? vhost) === vhost && (row.destination_type ?? 'queue') === 'queue'
            && row.destination === destination && row.source;
    }).map((row) => { return { source: row.source, key: row.routing_key, arguments: row.arguments ?? {} }; });
}

function validatePath(start, contracts) {
    const seen = new Set();
    let current = start;
    while (current.type === 'shovel') {
        const key = queueIdentity(current);
        if (seen.has(key)) { throw new Error(`Shovel cycle from ${queueIdentity(start)}`); }
        seen.add(key);
        current = contracts.get(queueIdentity(current.target));
        if (!current || !['consumer', 'shovel'].includes(current.type)) {
            throw new Error(`Missing terminal consumer for ${queueIdentity(start)}`);
        }
    }
}

function queuePolicies(placements, retention) {
    const policies = new Map();
    for (const policy of placements) {
        const row = placement.parse(policy);
        insert(policies, queueIdentity(row), row);
    }
    for (const policy of retention) {
        const row = reservation.parse(policy);
        insert(policies, queueIdentity(row), { ...row, type: 'reserve' });
    }
    return policies;
}

function declare(definitions, policies) {
    const contracts = new Map();
    for (const { node, vhost, queues, bindings } of definitions) {
        for (const definition of queues) {
            const base = queue.parse({ node, vhost: definition.vhost ?? vhost, queue: definition.name });
            const key = queueIdentity(base);
            const policy = policies.get(key) ?? { type: 'unclassified' };
            const row = { ...base, ...policy, bindings: bindingsFor(bindings, base.vhost, base.queue) };
            insert(contracts, key, row);
            policies.delete(key);
        }
    }
    if (policies.size) { throw new Error(`Unknown managed queue ${policies.keys().next().value}`); }
    return contracts;
}

/** Project broker declarations into contracts. Unclassified queues remain observable. */
export default function compileQueueContracts({ definitions, placements = [], retention = [] }) {
    const contracts = declare(definitions, queuePolicies(placements, retention));
    for (const row of contracts.values()) { validatePath(row, contracts); }
    return Array.from(contracts.values());
}
