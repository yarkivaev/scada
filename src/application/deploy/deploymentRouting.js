const routeFields = ['fan_in', 'fan_out', 'objects', 'ownership'];

function isMap(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** Resolve a catalog source. Route parameters select a stream from a shared endpoint. */
export function sourceAddress(sources, id, query) {
    if (typeof id !== 'string' || !Object.hasOwn(sources ?? {}, id)) {
        throw new TypeError(`Unknown source ${id}`);
    }
    const { address } = sources[id] ?? {};
    if (typeof address !== 'string' || !address.includes('://')) {
        throw new TypeError(`Source ${id} must declare an address`);
    }
    if (query === undefined) { return address; }
    if (!isMap(query)) { throw new TypeError(`Source ${id} query must be a map`); }
    const url = new URL(address);
    for (const [key, value] of Object.entries(query)) {
        if (!['string', 'number', 'boolean'].includes(typeof value)) {
            throw new TypeError(`Invalid query value for source ${id}: ${key}`);
        }
        url.searchParams.set(key, String(value));
    }
    return url.href;
}

function resolveInput(input, sources) {
    if (!Object.hasOwn(input, 'source')) {
        if (Object.hasOwn(input, 'query')) { throw new TypeError('Routing query requires a source reference'); }
        return input;
    }
    const { source, query, ...flow } = input;
    if (Object.hasOwn(flow, 'from')) { throw new TypeError('Routing input cannot declare both source and from'); }
    return { from: sourceAddress(sources, source, query), ...flow };
}

function apiPublications(server, publications) {
    if (!isMap(publications)) { throw new TypeError(`Routing publications for ${server.id} must be a map`); }
    const api = server.api ?? [];
    for (const id of Object.keys(publications)) {
        if (!api.some((entry) => { return entry.id === id; })) { throw new TypeError(`Unknown routing API ${id} on ${server.id}`); }
    }
    return api.map((entry) => {
        if (!Object.hasOwn(publications, entry.id)) { return entry; }
        if (Object.hasOwn(entry, 'publishes')) { throw new TypeError(`Server ${server.id} declares publishes twice for ${entry.id}`); }
        return { ...entry, publishes: publications[entry.id] };
    });
}

function withRoutes(server, route, sources) {
    if (!isMap(route)) { throw new TypeError(`Routing for ${server.id} must be a map`); }
    const result = { ...server };
    for (const [key, value] of Object.entries(route)) {
        if (key === 'publishes') {
            result.api = apiPublications(server, value);
        } else {
            if (!routeFields.includes(key)) { throw new TypeError(`Unknown routing field ${key} on ${server.id}`); }
            if (Object.hasOwn(server, key)) { throw new TypeError(`Server ${server.id} declares ${key} twice`); }
            if (!Array.isArray(value)) { throw new TypeError(`Routing ${key} for ${server.id} must be a list`); }
            result[key] = key === 'fan_in' ? value.map((input) => { return resolveInput(input, sources); }) : value;
        }
    }
    return result;
}

/** Project separately declared routes into the existing system-document shape. */
export default function resolveDeploymentRouting(document) {
    const { routes, ...rest } = document;
    if (routes === undefined) { return document; }
    if (!isMap(routes)) { throw new TypeError('Deployment routes must be a map'); }
    const servers = document.servers ?? [];
    for (const id of Object.keys(routes)) {
        if (!servers.some((server) => { return server.id === id; })) { throw new TypeError(`Unknown routing server ${id}`); }
    }
    return { ...rest, servers: servers.map((server) => {
        return Object.hasOwn(routes, server.id) ? withRoutes(server, routes[server.id], document.sources) : server;
    }) };
}
