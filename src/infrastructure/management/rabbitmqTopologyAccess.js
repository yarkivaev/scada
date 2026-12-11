import amqp from 'amqplib';
import { serialize } from 'node:v8';
import responseJson from './responseJson.js';
import { exactArchiveBindings, exactArchiveExchange, freezeBindingsDigest, idleFreezeQueue, parameterDigest } from '../../application/control/topologyLifecycle.js';

const encoded = encodeURIComponent;
const limit = 4 * 1024 * 1024;
const components = ['shovel', 'federation-upstream', 'federation-upstream-set'];
const collections = { exchange: 'exchanges', queue: 'queues', policy: 'policies' };

function bindingPath(host, item) {
    const target = item.destination_type === 'exchange' ? 'e' : 'q';
    return `bindings/${host}/e/${encoded(item.source)}/${target}/${encoded(item.destination)}`;
}

function resourcePath(host, resource, item) {
    if (resource === 'parameter') { return `parameters/${encoded(item.component)}/${host}/${encoded(item.name)}`; }
    return `${collections[resource]}/${host}/${encoded(item.name)}`;
}

function definition(item) {
    return Object.fromEntries(Object.entries(item).filter(([key]) => { return !['name', 'vhost', 'component'].includes(key); }));
}

function publishConfirmed(channel, { archive, archiveExchange = '' }, message) {
    const body = serialize({ content: message.content, properties: message.properties, fields: message.fields });
    return new Promise((resolve, reject) => {
        function unroutable() { reject(new Error('Archive queue is unavailable')); }
        channel.once('return', unroutable);
        channel.publish(archiveExchange, archive, body, { persistent: true, mandatory: true, contentType: 'application/x-v8-serialized' }, (error) => {
            channel.removeListener('return', unroutable);
            if (error) { reject(error); } else { resolve(); }
        });
    });
}

async function archiveBatch(channel, source, destination, guard) {
    /* eslint-disable no-await-in-loop -- Never acknowledge a source delivery before its own archive confirmation. */
    let count = 0;
    for (; count < 256; count += 1) {
        if (count % 16 === 0 && !await guard()) { break; }
        const delivery = await channel.get(source, { noAck: false });
        if (!delivery) { break; }
        await publishConfirmed(channel, destination, delivery);
        channel.ack(delivery);
    }
    /* eslint-enable no-await-in-loop */
    return count > 0;
}

async function confirmedArchive(url, { name, archive, archiveExchange }, guard) {
    if (!url) { throw new Error('Queue archive transport is unavailable'); }
    const connection = await amqp.connect(url, { timeout: 4000 });
    connection.on('error', () => { return undefined; });
    const deadline = setTimeout(() => { connection.connection.stream.destroy(); }, 12000).unref();
    try {
        const channel = await connection.createConfirmChannel();
        channel.on('error', () => { return undefined; });
        const moved = await archiveBatch(channel, name, { archive, archiveExchange }, guard);
        await channel.close();
        return moved;
    } finally {
        clearTimeout(deadline);
        await connection.close().catch(() => { return undefined; });
    }
}

function brokerError(code) {
    return Object.assign(new Error('RabbitMQ topology request failed'), { code });
}

function management(url, username, password) {
    const origin = new URL(url);
    if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash) {
        throw new Error('Invalid topology broker URL');
    }
    const authorization = `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}`;
    return async function request(method, path, body) {
        const response = await fetch(new URL(`/api/${path}`, origin), {
            method, redirect: 'manual', headers: { authorization, 'content-type': 'application/json' },
            ...(body && { body: JSON.stringify(body) }), signal: AbortSignal.timeout(7000)
        }).catch(() => { throw brokerError('BROKER_TRANSPORT'); });
        if (!response.ok) { throw brokerError(`BROKER_HTTP_${response.status}`); }
        if (method === 'GET') { return responseJson(response, limit); }
        await response.body?.cancel().catch(() => { return undefined; });
        return undefined;
    };
}

function archiveURL(value, { url, vhost, username, password }) {
    if (!value) { return undefined; }
    const uri = new URL(value);
    if (!['amqp:', 'amqps:'].includes(uri.protocol) || uri.hostname !== new URL(url).hostname
        || (decodeURIComponent(uri.pathname.slice(1)) || '/') !== vhost || uri.search || uri.hash
        || decodeURIComponent(uri.username) !== username || decodeURIComponent(uri.password) !== password) {
        throw new Error('Archive transport must use the topology broker and vhost identity');
    }
    return uri.toString();
}

async function validateArchiveRoute(request, host, exchange, archive) {
    const path = `exchanges/${host}/${encoded(exchange)}`;
    const [exchangeInfo, bindings] = await Promise.all([request('GET', path), request('GET', `${path}/bindings/source`)]);
    if (!exactArchiveExchange(exchangeInfo, exchange) || !exactArchiveBindings(bindings, exchange, archive)) {
        throw new Error('Named archive exchange must route only to the archive queue');
    }
}

function confirmedTopologyArchive(request, host, amqpUrl, operation, guard) {
    const { archive, archiveExchange } = operation;
    return confirmedArchive(amqpUrl, operation, async () => {
        const target = await request('GET', `queues/${host}/${encoded(archive)}`);
        if (!target.durable || target.auto_delete || target.exclusive || target.policy || target.operator_policy
            || target.consumers !== 0 || target.messages_unacknowledged !== 0
            || Object.keys(target.arguments ?? {}).length || Object.keys(target.effective_policy_definition ?? {}).length) {
            throw new Error('Archive queue has a consumer, expiry, overflow, or unexpected settings');
        }
        if (archiveExchange) { await validateArchiveRoute(request, host, archiveExchange, archive); }
        return guard();
    });
}

async function deleteEmpty(request, host, name, guard) {
    const path = `queues/${host}/${encoded(name)}`;
    const queue = await request('GET', path);
    if (queue.type !== 'classic' || queue.messages_ready !== 0 || queue.messages_unacknowledged !== 0 || queue.consumers !== 0) {
        throw new Error('Only an idle, empty classic queue can be deleted');
    }
    if (!await guard()) { return false; }
    await request('DELETE', `${path}?if-empty=true&if-unused=true`);
    return true;
}

async function deleteParameter(request, host, item, digest, guard) {
    if (item.component !== 'federation-upstream') { throw new Error('Only named federation upstreams can be retired'); }
    const path = resourcePath(host, 'parameter', item);
    if (parameterDigest(await request('GET', path)) !== digest || !await guard()) { return false; }
    await request('DELETE', path);
    return true;
}

async function freezeBinding(request, host, { item, bindingsDigest }, guard) {
    const path = `queues/${host}/${encoded(item.destination)}`;
    const [queue, bindings] = await Promise.all([request('GET', path), request('GET', `${path}/bindings`)]);
    if (!idleFreezeQueue(queue) || !Array.isArray(bindings) || freezeBindingsDigest(bindings) !== bindingsDigest || !await guard()) {
        return false;
    }
    await request('DELETE', `${bindingPath(host, item)}/${encoded(item.properties_key)}`);
    return true;
}

function mutate(request, host, amqpUrl, operation, guard) {
    const { action, resource, item, name } = operation;
    switch (action) {
        case 'bind':
            return request('POST', bindingPath(host, item), { routing_key: item.routing_key, arguments: item.arguments ?? {} });
        case 'unbind':
            return request('DELETE', `${bindingPath(host, item)}/${encoded(item.properties_key)}`);
        case 'freeze-binding':
            return freezeBinding(request, host, operation, guard);
        case 'delete-empty':
            return deleteEmpty(request, host, name, guard);
        case 'delete-parameter':
            return deleteParameter(request, host, item, operation.digest, guard);
        case 'archive':
            return confirmedTopologyArchive(request, host, amqpUrl, operation, guard);
        case 'put':
            return request('PUT', resourcePath(host, resource, item), definition(item));
        default:
            throw new Error('Invalid topology operation');
    }
}

export default function rabbitmqTopologyAccess({ url, vhost, username, password, amqpUrl, inspectParameters = true }) {
    const request = management(url, username, password);
    const archive = archiveURL(amqpUrl, { url, vhost, username, password });
    const host = encoded(vhost);
    return {
        async inventory() {
            const parameterRequests = inspectParameters ? components.map((component) => {
                return request('GET', `parameters/${component}/${host}`);
            }) : [];
            const [exchanges, queues, bindings, policies, ...parameters] = await Promise.all([
                request('GET', `exchanges/${host}`), request('GET', `queues/${host}`), request('GET', `bindings/${host}`),
                request('GET', `policies/${host}`), ...parameterRequests
            ]);
            if (![exchanges, queues, bindings, policies, ...parameters].every(Array.isArray)) {
                throw new Error('Incomplete topology inventory');
            }
            return { exchanges, queues, bindings, parameters: parameters.flat(), policies };
        },
        async apply(operation, guard) {
            if (!await guard()) { return false; }
            return await mutate(request, host, archive, operation, guard) !== false;
        }
    };
}
