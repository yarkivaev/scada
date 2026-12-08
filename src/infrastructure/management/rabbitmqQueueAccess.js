import responseJson from './responseJson.js';

const limit = 4 * 1024 * 1024;
const pageSize = 100;
const maxPages = 10;
const encoded = encodeURIComponent;

function list(data) {
    if (!Array.isArray(data)) { throw new Error('Invalid RabbitMQ topology list'); }
    return data;
}

function pagination(data) {
    if (!Array.isArray(data?.items) || !Number.isInteger(data.page_count) || data.page_count < 0 || data.page_count > maxPages) {
        throw new Error('Invalid or oversized RabbitMQ queue scope');
    }
    return data;
}

function queueLimit(row) {
    const effective = row.effective_policy_definition ?? {};
    const bytes = [row.arguments?.['x-max-length-bytes'], effective['max-length-bytes']]
        .filter((value) => { return Number.isSafeInteger(value) && value > 0; });
    const overflow = [row.arguments?.['x-overflow'], effective.overflow].filter(Boolean);
    return { ...(bytes.length && { maxBytes: Math.min(...bytes) }),
        ...(overflow.length && overflow.every((mode) => { return mode === overflow[0]; }) && { overflow: overflow[0] }) };
}

function reading(row, links, consumers, nodes, ownerTags) {
    const stats = row.message_stats;
    const owners = Object.entries(ownerTags).filter(([, identity]) => {
        return Boolean(identity?.user && identity.tag) && consumers.some((consumer) => {
            return consumer.queue?.name === row.name && consumer.consumer_tag === identity.tag
                && consumer.channel_details?.user === identity.user && consumer.active === true;
        });
    }).map(([name]) => { return name; });
    return {
        name: row.name, ready: row.messages_ready, unacked: row.messages_unacknowledged, consumers: row.consumers,
        bytes: row.message_bytes, inbound: links.filter(({ queue }) => { return queue === row.name; }).length,
        published: stats?.publish, acknowledged: stats?.ack, generation: row.node, uptimeMs: nodes.get(row.node), owners,
        ...queueLimit(row)
    };
}

async function queuePages(request, host, signal) {
    function page(index) { return request('GET', `queues/${host}?pagination=true&page_size=${pageSize}&page=${index}`, signal).then(pagination); }
    const first = await page(1);
    const rest = await Promise.all(Array.from({ length: Math.max(0, first.page_count - 1) }, (_ignored, index) => { return page(index + 2); }));
    const rows = [first, ...rest].flatMap(({ items }) => { return items; });
    if (rest.some(({ page_count: count }) => { return count !== first.page_count; })
        || new Set(rows.map(({ name }) => { return name; })).size !== rows.length) {
        throw new Error('RabbitMQ queue pagination changed during the snapshot');
    }
    return rows;
}

function endpointVhost(uri) {
    try {
        const { protocol, pathname } = new URL(uri);
        return ['amqp:', 'amqps:'].includes(protocol) ? (decodeURIComponent(pathname.slice(1)) || '/') : undefined;
    } catch { return undefined; }
}

function shovelReferences(shovels) {
    const queueReferences = shovels.flatMap((row) => {
        return [['source', row.src_queue, row.src_uri],
            ['destination', row.dest_queue ?? (row.dest_exchange === '' ? row.dest_exchange_key : undefined), row.dest_uri]]
            .filter(([, queue]) => { return typeof queue === 'string' && queue.length > 0; })
            .map(([side, queue, uri]) => {
                const vhost = endpointVhost(uri);
                return { queue, name: row.name, kind: `shovel-${side}`, ...(vhost !== undefined && { vhost }) };
            });
    });
    const queueReferencesComplete = shovels.every((row) => {
        return row.state === 'running' && ['shovel-source', 'shovel-destination'].every((side) => {
            return queueReferences.some(({ name, kind }) => { return name === row.name && kind === side; });
        });
    });
    return { queueReferences, queueReferencesComplete };
}

async function snapshot(request, { node, vhost, ownerTags, shovels, auditReferences }, host) {
    const signal = AbortSignal.timeout(7000);
    const [rows, bindings, consumers, upstreams, members] = await Promise.all([
        queuePages(request, host, signal), request('GET', `bindings/${host}`, signal).then(list),
        request('GET', `consumers/${host}`, signal).then(list),
        shovels || auditReferences ? request('GET', `shovels/${host}`, signal).then(list).catch((error) => {
            if (shovels) { throw error; }
            return null;
        }) : [],
        request('GET', 'nodes', signal).then(list)
    ]);
    const links = bindings.filter((row) => { return row.destination_type === 'queue' && row.source; }).map((row) => {
        return { source: row.source, queue: row.destination, key: row.routing_key, arguments: row.arguments ?? {}, propertiesKey: row.properties_key };
    });
    const nodes = new Map(members.map(({ name, uptime }) => { return [name, uptime]; }));
    return {
        node, vhost, at: Date.now(), complete: true, bindings: links,
        shovels: Object.fromEntries((upstreams ?? []).map(({ name, state }) => { return [name, state]; })),
        ...(auditReferences && upstreams && shovelReferences(upstreams)),
        queues: rows.map((row) => { return reading(row, links, consumers, nodes, ownerTags); })
    };
}

export default function rabbitmqQueueAccess({ url, node, vhost, username, password, ownerTags = {}, write = true, shovels = true, auditReferences = false }) {
    const origin = new URL(url);
    if (!['http:', 'https:'].includes(origin.protocol) || origin.username || origin.password || origin.pathname !== '/'
        || origin.search || origin.hash || (username === undefined) !== (password === undefined)) {
        throw new TypeError('Invalid RabbitMQ management connection');
    }
    const auth = username === undefined ? {} : { authorization: `Basic ${Buffer.from(`${username}:${password}`).toString('base64')}` };
    const host = encoded(vhost);
    async function request(method, path, signal, body) {
        const response = await fetch(new URL(`/api/${path}`, origin), {
            method, redirect: 'error', signal,
            headers: { ...auth, ...(body && { 'content-type': 'application/json' }) },
            body: body && JSON.stringify(body)
        }).catch(() => { throw new Error('RabbitMQ management request unavailable'); });
        if (!response.ok) { throw new Error(`RabbitMQ management HTTP ${response.status}`); }
        if (method === 'GET') { return responseJson(response, limit); }
        await response.body?.cancel();
        return undefined;
    }
    function bindingPath(binding) {
        return `bindings/${host}/e/${encoded(binding.source)}/q/${encoded(binding.queue)}`;
    }
    return {
        sample() { return snapshot(request, { node, vhost, ownerTags, shovels, auditReferences }, host); },
        async detach(binding) {
            if (!write || !binding.propertiesKey) { throw new Error('RabbitMQ binding modification is unavailable'); }
            await request('DELETE', `${bindingPath(binding)}/${encoded(binding.propertiesKey)}`, AbortSignal.timeout(5000));
        },
        async attach(binding) {
            if (!write) { throw new Error('RabbitMQ binding modification is unavailable'); }
            await request('POST', bindingPath(binding), AbortSignal.timeout(5000), { routing_key: binding.key, arguments: binding.arguments });
        }
    };
}
