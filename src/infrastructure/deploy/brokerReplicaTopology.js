import rabbitmqDefinitions from '../messaging/rabbitmq/definitions.js';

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
    return {
        vhost: options.vhost,
        component: 'shovel',
        name: `${stream.name}-to-${target.node}`,
        value: {
            'src-protocol': 'amqp091', 'src-uri': source.uri, 'src-queue': queue,
            'dest-protocol': 'amqp091', 'dest-uri': target.uri,
            ...(exchange === undefined ? { 'dest-queue': landing } : { 'dest-exchange': exchange }),
            'reconnect-delay': options.reconnectDelay, 'dest-publish-properties': { delivery_mode: 2 }
        }
    };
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
