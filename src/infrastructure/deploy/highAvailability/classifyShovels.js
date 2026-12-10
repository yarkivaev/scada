/**
 * Classification shovels from the live classify-record.
 *
 * The home group's queue moves to the owner's broker while
 * `active` is not home. A home owner has no shovel.
 *
 * {{{
 * shovelsFor({ mix: { active: 'beta' } }, brokers, central, rules)
 * }}}
 */
import { reconcileRabbitmqShovels } from '../../messaging/rabbitmq/reconcile.js';

function guest(uri) {
    const parsed = new URL(uri);
    if (parsed.username) { return uri; }
    parsed.username = 'guest';
    parsed.password = 'guest';
    return parsed.toString().replace(/\/$/u, '');
}
function assertEdge(uri, central) {
    const { host } = new URL(uri);
    if (host === new URL(central).host) { throw new TypeError(`Classification shovel must stay off the central broker ${host}`); }
    return uri;
}
function groupOf(group, rules) {
    const rule = rules.groups.find(({ id }) => { return id === group; });
    if (!rule) { throw new TypeError(`Unknown classify group ${group}`); }
    return rule;
}
function requireShovelQueues(group, source, destination, mesh) {
    const nodes = [source, destination];
    const eligibleOnly = mesh.groupQueuePlacement === 'eligible';
    if (nodes.some((node) => { return mesh.exchangeOnlyNodes?.includes(node) || (eligibleOnly && !group.preference?.includes(node)); })
        || ((eligibleOnly || mesh.exchangeOnlyNodes?.length) && !group.keys?.length)) {
        throw new TypeError(`Classification shovel for ${group.id} needs queues on both placement nodes`);
    }
}
function ownerOf(row) {
    return row?.checkpointStore === 'edge-etcd' ? row.active : row?.pending ?? row?.active;
}

/** Task holders from the legacy pending owner or current checkpoint assignment. */
export function holdersFrom(record) {
    return Object.fromEntries(Object.entries(record).flatMap(([group, row]) => {
        const owner = ownerOf(row);
        return owner ? [[`classify/${group}`, owner]] : [];
    }));
}
function shovel(group, home, owner, brokers, { central, prefix }) {
    const source = brokers[home];
    const destination = brokers[owner];
    if (!source || !destination) { throw new TypeError(`Missing broker for ${group}`); }
    assertEdge(source, central);
    assertEdge(destination, central);
    return { vhost: '/', component: 'shovel', name: `classify-${group}-to-${owner}`, value: {
        'src-protocol': 'amqp091', 'src-uri': guest(source), 'src-queue': prefix + group,
        'dest-protocol': 'amqp091', 'dest-uri': guest(destination), 'dest-queue': prefix + group,
        'reconnect-delay': 30, 'dest-publish-properties': { 'delivery_mode': 2 }
    } };
}
/** Edge-to-edge classify shovels for groups whose queue owner is not home. */
export function shovelsFor(record, brokers, central, rules) {
    return Object.entries(record).flatMap(([group, row]) => {
        const owner = ownerOf(row);
        if (!owner || row?.checkpointStore === 'edge-etcd') { return []; }
        const placement = groupOf(group, rules);
        const home = placement.home ?? placement.preference[0];
        if (owner === home) { return []; }
        requireShovelQueues(placement, home, owner, rules.mesh);
        return [shovel(group, home, owner, brokers, { central, prefix: rules.mesh.groupQueuePrefix })];
    });
}
function belongs(row, uri) {
    return uri && new URL(row.value['src-uri']).host === new URL(uri).host;
}
/** Reconcile home-owned classification shovels on this broker. */
export function applyShovels(record, brokers, options, rules) {
    const desired = shovelsFor(record, brokers, options.central, rules).filter((row) => { return belongs(row, brokers[options.nodeId]); });
    return reconcileRabbitmqShovels(desired, { ...options, vhost: options.vhost || '/',
        ownsShovel(row) { return /^classify-/u.test(row.name); } });
}
