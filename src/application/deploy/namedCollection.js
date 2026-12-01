import { sourceAddress } from './deploymentRouting.js';
import { processingOutputs, resolveWorkloads } from './namedProcessing.js';
import { eventRoutes, readerEvents } from './collectionEvents.js';
import { localOwner, localStateReference, placementMap } from './collectionPlacement.js';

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

function pullStream(id, declaration, sources, mappings) {
    const { source, path, query, mapping } = declaration;
    const input = sources[source];
    const { address } = input;
    if (typeof path !== 'string' || path.split('/').some((part) => { return !part; })) {
        throw new TypeError(`Invalid path for stream ${id}`);
    }
    if (typeof mapping === 'string' && !Object.hasOwn(mappings, mapping)) {
        throw new TypeError(`Unknown mapping ${mapping} for stream ${id}`);
    }
    const resolvedMapping = typeof mapping === 'string' ? mappings[mapping] : mapping;
    const secret = address && typeof address === 'object' && Object.keys(address).length === 1
        && typeof address.$secret === 'string' && address.$secret;
    if (secret && query !== undefined) { throw new TypeError(`Source ${source} cannot add query parameters to a secret address`); }
    return { ...declaration, id, source: input, address, from: secret ? address : sourceAddress(sources, source, query), path, name: path, resolvedMapping };
}

function resolveStream(id, declaration, sources, mappings) {
    const { source, type, query } = asMap(declaration, `Stream ${id}`);
    if (typeof source !== 'string' || !Object.hasOwn(sources ?? {}, source)) { throw new TypeError(`Unknown source ${source}`); }
    const input = asMap(sources[source], `Source ${source}`);
    if (input.mode !== 'push') { return pullStream(id, declaration, sources, mappings); }
    if (typeof type !== 'string' || !type || query !== undefined) { throw new TypeError(`Invalid push stream ${id}`); }
    return { ...declaration, id, source: input };
}

function readerNodes(id, eligible, reading, controlNodes, owners) {
    const list = Array.isArray(eligible) ? eligible : [eligible];
    return ids(list.map((node) => {
        if (!localStateReference(node)) { return node; }
        const homes = new Set(reading.map(({ path }) => { return localOwner(owners, path); }));
        if (homes.size !== 1 || homes.has(undefined)) { throw new TypeError(`Reader ${id} requires one local state placement`); }
        return [...homes][0];
    }), `eligible nodes for reader ${id}`, controlNodes);
}

function resolveReaders(declarations, streams, controlNodes, owners) {
    const readers = [];
    const assigned = new Set();
    for (const [id, declaration] of Object.entries(asMap(declarations, 'Control readers'))) {
        const { streams: included = [id], eligible, copies = 1, cost = 1, adapter, output } = asMap(declaration, `Reader ${id}`);
        const reading = ids(included, `streams for reader ${id}`, streams).map((stream) => {
            if (assigned.has(stream)) { throw new TypeError(`Stream ${stream} has more than one reader`); }
            assigned.add(stream);
            return streams.get(stream);
        });
        const nodes = readerNodes(id, eligible, reading, controlNodes, owners);
        if (!Number.isSafeInteger(copies) || copies < 1 || copies > nodes.length || !Number.isSafeInteger(cost) || cost < 1) {
            throw new TypeError(`Invalid copies or cost for reader ${id}`);
        }
        readers.push({ id, eligible: nodes, copies, cost, streams: reading,
            ...(adapter !== undefined && { adapter }), ...(output !== undefined && { output }) });
    }
    for (const id of streams.keys()) {
        if (!assigned.has(id)) { throw new TypeError(`Stream ${id} has no reader`); }
    }
    return readers;
}

function routeEntries(delivery, known) {
    if (!Array.isArray(delivery)) { return Object.entries(asMap(delivery, 'Delivery')); }
    return delivery.flatMap((route) => {
        return ids(asMap(route, 'Delivery group').streams, 'streams in delivery group', known).map((stream) => {
            return [stream, route];
        });
    });
}

function deliveryObjectPath({ path, producers }) {
    if (path === undefined || producers?.length > 1) { return undefined; }
    return producers?.[0]?.machine ?? path;
}

function localDelivery(targets, stream, owners) {
    if (!targets.some(localStateReference)) { return { dynamic: false }; }
    const path = deliveryObjectPath(stream);
    return { dynamic: path === undefined, home: localOwner(owners, path) };
}

function routeDestinations(id, route, stream, servers, owners) {
    const { to, viaApi } = asMap(route, `Delivery ${id}`);
    if (Object.hasOwn(route, 'from')) { throw new TypeError(`Delivery ${id} cannot declare from`); }
    if (viaApi !== undefined && (typeof viaApi !== 'string' || !viaApi)) { throw new TypeError(`Invalid delivery API for ${id}`); }
    const targets = Array.isArray(to) ? to : [to];
    const { dynamic, home } = localDelivery(targets, stream, owners);
    const resolved = targets.filter((target) => { return !localStateReference(target); });
    if (home !== undefined && !resolved.includes(home)) { resolved.push(home); }
    if (!dynamic || resolved.length > 0) { ids(resolved, `destinations for stream ${id}`, servers); }
    return { to: resolved, viaApi, ...(dynamic && { localState: true }) };
}

function routes(delivery, streams, servers, owners) {
    const destinations = new Map();
    for (const [id, route] of routeEntries(delivery, streams)) {
        const stream = streams.get(id);
        if (!stream) { throw new TypeError(`Unknown delivery stream ${id}`); }
        if (destinations.has(id)) { throw new TypeError(`Stream ${id} has more than one delivery declaration`); }
        destinations.set(id, routeDestinations(id, route, stream, servers, owners));
    }
    return Object.fromEntries(destinations);
}

function outputStreams(streams, outputs) {
    const deliverable = new Map(streams);
    for (const [id, output] of Object.entries(outputs)) {
        if (deliverable.has(id)) { throw new TypeError(`Processing output conflicts with stream ${id}`); }
        deliverable.set(id, output);
    }
    const aliases = [...streams.values()].filter(({ output }) => { return output !== undefined; });
    for (const stream of aliases) {
        const prior = deliverable.get(stream.output);
        if (typeof stream.output !== 'string' || !stream.output || (prior && prior.type !== stream.type)) {
            throw new TypeError(`Invalid output alias for stream ${stream.id}`);
        }
        if (!prior) { deliverable.set(stream.output, { type: stream.type }); }
    }
    return deliverable;
}

function knownControlNodes(nodes, serverIds) {
    const members = new Set(nodes.map(({ id }) => { return id; }));
    if (members.size !== nodes.length) { throw new TypeError('Invalid control membership'); }
    if ([...members].some((id) => { return !serverIds.has(id); })) { throw new TypeError('Unknown control node'); }
    return members;
}

/** Resolve named collection inputs without assigning readers to machines. */
export function resolveCollection(document) {
    const { controlPlane, sources, streams, mappings = {}, servers = [], delivery = {}, externalPublications = {} } = document;
    const serverIds = new Set(servers.map(({ id }) => { return id; }));
    const controlNodes = knownControlNodes(controlPlane?.nodes ?? [], serverIds);
    const resolved = new Map(Object.entries(asMap(streams, 'Streams')).map(([id, stream]) => {
        return [id, resolveStream(id, stream, sources, mappings)];
    }));
    const physical = new Map([...resolved].filter(([, stream]) => { return stream.source.mode !== 'push'; }));
    const objectOwners = placementMap(document, serverIds);
    const workloads = resolveWorkloads(document);
    const outputs = processingOutputs(document, workloads);
    const deliverable = outputStreams(resolved, outputs);
    const destinations = routes(delivery, deliverable, serverIds, objectOwners);
    const readers = resolveReaders(controlPlane?.readers, physical, controlNodes, objectOwners);
    return {
        readers, delivery: destinations, objectOwners, externalPublications, outputs,
        events: [...eventRoutes({ document, streams: resolved, outputs, delivery: destinations, owners: objectOwners, workloads }),
            ...readerEvents(readers, deliverable, destinations, objectOwners)]
    };
}
