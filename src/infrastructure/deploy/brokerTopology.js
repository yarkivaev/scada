import subscriptions from '../../application/deploy/subscriptions.js';
import rabbitmqDefinitions from '../messaging/rabbitmq/definitions.js';

export { brokerShovel } from '../messaging/rabbitmq/definitions.js';

/** Normalize an AMQP URL with an optional fallback or overriding identity. */
export function brokerUri(uri, { username, password, override = false } = {}) {
    const parsed = new URL(uri);
    if (username && (override || !parsed.username)) {
        parsed.username = username;
        parsed.password = password;
    }
    return parsed.toString().replace(/\/$/u, '');
}

/** Resolve a declared service or a broker NodePort on the host of another service. */
export function brokerEndpoint(document, node, { service, fallbackService, fallbackPort, identity } = {}) {
    const services = document.servers?.find(({ id }) => { return id === node; })?.api || [];
    const direct = services.find(({ id }) => { return id === service; })?.url;
    if (direct) { return identity ? brokerUri(direct, identity) : direct; }
    const fallback = services.find(({ id }) => { return id === fallbackService; })?.url;
    if (!fallback || !fallbackPort) { throw new TypeError(`Missing broker endpoint for ${node}`); }
    const uri = `amqp://${new URL(fallback).hostname}:${fallbackPort}`;
    return identity ? brokerUri(uri, identity) : uri;
}

/** Merge federation resources and restrict bindings to keys published at this node. */
export function attachBrokerMesh(document, node, topology, { peers, endpoint, federation, restrict }) {
    const present = new Set((document.servers || []).map(({ id }) => { return id; }));
    if (!peers.includes(node) || !present.has(node)) { return topology; }
    const endpoints = Object.fromEntries(peers.filter((id) => { return present.has(id); }).flatMap((id) => {
        try { return [[id, endpoint(document, id)]]; } catch { return []; }
    }));
    const extra = federation(node, endpoints);
    for (const kind of ['parameters', 'policies', 'bindings']) {
        topology[kind] = [...topology[kind] || [], ...extra[kind] || []];
    }
    for (const kind of ['queues', 'exchanges']) {
        const names = new Set((topology[kind] || []).map(({ name }) => { return name; }));
        topology[kind] = [...topology[kind] || [], ...(extra[kind] || []).filter(({ name }) => { return !names.has(name); })];
    }
    if (restrict) {
        topology.bindings = topology.bindings.map((row) => {
            if (row.destination !== restrict.queue || !Object.hasOwn(restrict.keys, row.routing_key)) { return row; }
            return { ...row, routing_key: restrict.keys[row.routing_key] };
        });
    }
    return topology;
}

/** Publishers on an API and physical inputs local to the broker. */
export function brokerStreamRoutes(source, { service, passive, local }) {
    const publishers = source.api.find(({ id }) => { return id === service; })?.publishes || [];
    return [...publishers.map(passive), ...source.fan_in.filter(({ from }) => { return from.includes('://'); }).map(local)];
}

/** Use a family wildcard when every declared route in that family is subscribed. */
export function brokerStreamBindings(routes, subscribed) {
    const families = new Map();
    routes.forEach((row) => {
        if (!row.family) { return; }
        if (!families.has(row.family)) { families.set(row.family, []); }
        families.get(row.family).push(row);
    });
    return [...new Set([...families].flatMap(([family, rows]) => {
        const selected = rows.filter(({ name }) => { return subscribed.has(name); });
        return selected.length === rows.length ? [`${family}.#`] : selected.flatMap(({ keys }) => { return keys; });
    }))];
}

/** Effective physical inputs and subscriptions when one broker also hosts a peer's inputs. */
export function brokerStreams(document, source, { service, additionalSource }) {
    const additional = additionalSource && document.servers.find(({ id }) => { return id === additionalSource; });
    const host = additional ? { ...source, fan_in: [...source.fan_in,
        ...additional.fan_in.filter(({ from }) => { return from.includes('://'); })] } : source;
    const links = [...subscriptions(document, source.id), ...(additional ? subscriptions(document, additional.id) : [])]
        .filter(({ api }) => { return !api || api === service; });
    return {
        host,
        subscriptionsTo(to) {
            return new Set(links.filter((row) => { return row.to === to; }).map(({ name }) => { return name; }));
        }
    };
}

/** One outbox per route group selected by the downstream subscription. */
export function brokerPeerOutboxes(peer, routes, subscribed, outbox) {
    const rows = routes.filter(({ peer: group, name }) => { return group && subscribed.has(name); });
    return [...new Set(rows.map(({ peer: group }) => { return group; }))].map((group) => {
        const selected = rows.filter((row) => { return row.peer === group; });
        return { ...outbox(group, peer), keys: [...new Set(selected.flatMap(({ keys }) => { return keys; }))] };
    });
}

/** Durable forwarders to a declared endpoint, skipping families with no subscribed keys. */
export function brokerOutboxes(families, { sourceUri, destinationUri, reconnectDelay, exchange, destination }) {
    return families.filter(({ keys }) => { return keys.length; }).map(({ family, keys }) => {
        const name = exchange(family);
        return { exchange: name, queue: `${name}.outbox`, keys,
            shovel: { name: `${family.replaceAll('_', '-')}-to-${destination}`, sourceUri, destinationUri,
                destinationExchange: name, reconnectDelay } };
    });
}

/** Add durable queues, typed bindings, and missing topic exchanges to a definition. */
export function appendBrokerResources(result, { vhost = '/', exchanges = [], queues = [], bindings = [] }) {
    const resources = rabbitmqDefinitions({ vhost, queues, exchanges });
    const names = new Set(result.exchanges.filter((row) => { return row.vhost === vhost; }).map(({ name }) => { return name; }));
    result.exchanges.push(...resources.exchanges.filter(({ name }) => { return !names.has(name); })
        .map((row) => { return { ...row, arguments: {} }; }));
    result.queues.push(...resources.queues);
    result.bindings.push(...bindings.map(({ source, destination, key, type = 'queue' }) => {
        return { source, vhost, destination, destination_type: type, routing_key: key, arguments: {} };
    }));
    return result;
}

/** Declare topic exchanges and the queue bindings needed by a collector. */
export function brokerSinkOptions(broker, exchange) {
    const bindings = broker.bindings.filter(({ source }) => { return source === exchange; });
    const queues = new Set(bindings.map(({ destination }) => { return destination; }));
    return { exchanges: [{ name: exchange, type: 'topic', options: { durable: true } }],
        queues: [...queues].map((name) => { return { name, options: { durable: true, autoDelete: false } }; }),
        bindings: bindings.map(({ destination, source, routing_key: pattern }) => { return { queue: destination, exchange: source, pattern }; }) };
}
