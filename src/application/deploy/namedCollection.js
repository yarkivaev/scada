import { sourceAddress } from './deploymentRouting.js';

function asMap(value, label) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) { throw new TypeError(`${label} must be a map`); }
    return value;
}

function ids(value, label, known) {
    const list = typeof value === 'string' ? [value] : value;
    if (!Array.isArray(list) || list.length === 0 || new Set(list).size !== list.length
        || list.some((id) => { return typeof id !== 'string' || !known.has(id); })) {
        throw new TypeError(`Invalid ${label}`);
    }
    return list;
}

function resolveStream(id, declaration, sources, mappings) {
    const { source, path, query, mapping } = asMap(declaration, `Stream ${id}`);
    const from = sourceAddress(sources, source, query);
    if (typeof path !== 'string' || path.split('/').some((part) => { return !part; })) {
        throw new TypeError(`Invalid path for stream ${id}`);
    }
    if (typeof mapping === 'string' && !Object.hasOwn(mappings, mapping)) {
        throw new TypeError(`Unknown mapping ${mapping} for stream ${id}`);
    }
    const resolvedMapping = typeof mapping === 'string' ? mappings[mapping] : mapping;
    return { ...declaration, id, source: sources[source], address: sources[source].address, from, path, name: path, resolvedMapping };
}

function resolveReaders(declarations, streams, controlNodes) {
    const readers = [];
    const assigned = new Set();
    for (const [id, declaration] of Object.entries(asMap(declarations, 'Control readers'))) {
        const { streams: included = [id], eligible, copies = 1, cost = 1 } = asMap(declaration, `Reader ${id}`);
        const nodes = ids(eligible, `eligible nodes for reader ${id}`, controlNodes);
        if (!Number.isSafeInteger(copies) || copies < 1 || copies > nodes.length || !Number.isSafeInteger(cost) || cost < 1) {
            throw new TypeError(`Invalid copies or cost for reader ${id}`);
        }
        const reading = ids(included, `streams for reader ${id}`, streams).map((stream) => {
            if (assigned.has(stream)) { throw new TypeError(`Stream ${stream} has more than one reader`); }
            assigned.add(stream);
            return streams.get(stream);
        });
        readers.push({ id, eligible: nodes, copies, cost, streams: reading });
    }
    for (const id of streams.keys()) {
        if (!assigned.has(id)) { throw new TypeError(`Stream ${id} has no reader`); }
    }
    return readers;
}

/** Resolve named collection inputs without assigning readers to machines. */
export function resolveCollection(document) {
    const { controlPlane, sources, streams, mappings = {}, servers = [], delivery = {}, objectOwners = {}, externalPublications = {} } = document;
    const serverIds = new Set(servers.map(({ id }) => { return id; }));
    const controlNodes = new Set(controlPlane?.nodes?.map(({ id }) => { return id; }));
    if ([...controlNodes].some((id) => { return !serverIds.has(id); })) { throw new TypeError('Unknown control node'); }
    const resolved = new Map(Object.entries(asMap(streams, 'Streams')).map(([id, stream]) => {
        return [id, resolveStream(id, stream, sources, mappings)];
    }));
    const destinations = Object.fromEntries(Object.entries(asMap(delivery, 'Delivery')).map(([stream, route]) => {
        if (!resolved.has(stream)) { throw new TypeError(`Unknown delivery stream ${stream}`); }
        const { to, viaApi } = asMap(route, `Delivery ${stream}`);
        if (viaApi !== undefined && (typeof viaApi !== 'string' || !viaApi)) { throw new TypeError(`Invalid delivery API for ${stream}`); }
        return [stream, { to: ids(to, `destinations for stream ${stream}`, serverIds), viaApi }];
    }));
    return { readers: resolveReaders(controlPlane?.readers, resolved, controlNodes), delivery: destinations, objectOwners, externalPublications };
}
