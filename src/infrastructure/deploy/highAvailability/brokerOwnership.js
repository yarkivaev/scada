import { federationOwnership } from './classifyFederation.js';

/** Limit topology pruning to definitions owned by the specified deployment. */
export function brokerOwnership(desired, rules, pruneShovels = [], nodeId = undefined) {
    const { sourcePrefix, outboxPattern, shovelSuffix } = rules.brokerPruning;
    const outboxes = new RegExp(outboxPattern, 'u');
    const queues = new Set(desired.queues.map(({ name }) => { return name; }));
    return {
        ...federationOwnership(rules, nodeId),
        ownsBinding(row) {
            return row.destination_type === 'queue' && row.source.startsWith(sourcePrefix)
                && (queues.has(row.destination) || outboxes.test(row.destination));
        },
        ownsShovel(row) {
            return (row.name.endsWith(shovelSuffix) || pruneShovels.includes(row.name))
                && String(row.value['src-queue']).startsWith(sourcePrefix);
        }
    };
}
