import { acceptEpoch } from './highAvailability/supervisorReplica.js';
import rabbitmqDefinitions, { brokerShovel } from '../messaging/rabbitmq/definitions.js';

function endpoint(value, blockedHost) {
    const url = new URL(value);
    if (url.host === blockedHost) { throw new TypeError(`Replica shovel must stay off the blocked broker ${url.host}`); }
    if (!url.username) {
        url.username = 'guest';
        url.password = 'guest';
    }
    return url.toString().replace(/\/$/u, '');
}

function shovel(stream, source, target, options, restore) {
    const queue = `${stream.queue}.to-${target.node}`;
    const exchange = restore ? stream.restore.exchange : undefined;
    const outbox = stream.forwardOutbox ? queue : stream.queue;
    const landing = restore ? stream.restore.queue : outbox;
    return brokerShovel({ vhost: options.vhost, reconnectDelay: options.reconnectDelay, name: `${stream.name}-to-${target.node}`,
        sourceUri: source.uri, queue, destinationUri: target.uri, exchange,
        destinationQueue: exchange === undefined ? landing : undefined });
}

/** Plan primary-to-standby copies and standby-to-primary restoration for declared streams. */
export function replicaShovels({ leader, standby, brokers, blocked, streams, vhost = '/', reconnectDelay = 30 }) {
    if (leader === standby) { throw new TypeError('Replica endpoints cannot use the same node'); }
    const blockedHost = blocked ? new URL(blocked).host : undefined;
    const primary = { node: leader, uri: endpoint(brokers[leader], blockedHost) };
    const secondary = { node: standby, uri: endpoint(brokers[standby], blockedHost) };
    return streams.flatMap((stream) => {
        return [
            shovel(stream, primary, secondary, { vhost, reconnectDelay }, false),
            shovel(stream, secondary, primary, { vhost, reconnectDelay }, true)
        ];
    });
}

/** Describe pair ownership, ingest queues and restoration targets for configured streams. */
export function brokerReplicaPlan({ leader, standby, epoch, brokers, blocked, exchange, streams, vhost, reconnectDelay }) {
    if (!brokers[leader] || !brokers[standby]) { throw new TypeError('Missing replica broker'); }
    if (!acceptEpoch(epoch, epoch)) { throw new TypeError(`Writer epoch must be positive, message ${epoch} current ${epoch}`); }
    const shovels = replicaShovels({ leader, standby, brokers, blocked, streams, vhost, reconnectDelay });
    const ingest = Object.fromEntries(streams.map(({ id, queue }) => { return [id, queue]; }));
    const restore = Object.fromEntries(streams.map(({ id, restore: target }) => { return [id, target.exchange ?? target.queue]; }));
    return { writer: leader, standby, epoch, exchange, shovels, ingest: { node: standby, ...ingest }, restore: { node: leader, ...restore } };
}

function appendDistinct(target, rows) {
    rows.forEach((row) => {
        if (!target.some((item) => { return item.name === row.name && item.vhost === row.vhost; })) {
            target.push(row);
        }
    });
}

function append(result, input) {
    const { exchanges, queues, bindings } = rabbitmqDefinitions(input);
    appendDistinct(result.exchanges, exchanges);
    appendDistinct(result.queues, queues);
    result.bindings.push(...bindings);
}

function routes(source, destination, keys = []) {
    return keys.map((key) => { return { source, destination, key }; });
}

/** Add replica resources to an existing broker definition without replacing its declarations. */
export function appendReplicaTopology(result, { landings = [], copies = [], vhost = '/' }) {
    landings.forEach(({ exchange, queue, keys, bindings = [] }) => {
        append(result, { vhost, exchanges: [exchange], queues: [queue], bindings: [...routes(exchange, queue, keys), ...bindings] });
    });
    copies.forEach(({ shovel: copy, source, keys }) => {
        const queue = copy.value['src-queue'];
        result.parameters.push(copy);
        append(result, { vhost, queues: [queue], bindings: routes(source, queue, keys) });
    });
    return result;
}


function replicaCopies(replica, { brokers, blocked, vhost, host }) {
    const { shovels } = brokerReplicaPlan({ ...replica, brokers, blocked, vhost });
    return replica.streams.flatMap(({ source, keys }, index) => {
        return shovels.slice(index * 2, index * 2 + 2).filter(({ value }) => {
            return new URL(value['src-uri']).host === host;
        }).map((copy) => { return { shovel: copy, source, keys }; });
    });
}

/** Attach local landings and the copies published by a broker in an ordered fleet. */
export function appendBrokerReplicas(result, { node, brokers, blocked, replicas, vhost = '/' }) {
    const landings = replicas.filter(({ leader }) => { return leader === node; })
        .flatMap((replica) => { return replica.landings; });
    const host = brokers[node] && new URL(brokers[node]).host;
    const copies = host ? replicas.flatMap((replica) => { return replicaCopies(replica, { brokers, blocked, vhost, host }); }) : [];
    return appendReplicaTopology(result, { landings, copies, vhost });
}
