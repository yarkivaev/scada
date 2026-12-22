import { resolveCollection } from './namedCollection.js';
import { fits, zipped } from './expandPattern.js';
import { profileDefinitionFor } from './releaseNodes.js';
import streamNamespace from './streamNamespace.js';

function addPublications(servers, declarations) {
    for (const [node, publications] of Object.entries(declarations)) {
        const server = servers.get(node);
        if (!server) { throw new TypeError(`Unknown publication node ${node}`); }
        for (const [id, publishes] of Object.entries(publications)) {
            if (!server.api?.some((api) => { return api.id === id; })) { throw new TypeError(`Unknown publication API ${id} on ${node}`); }
            if (!Array.isArray(publishes)) { throw new TypeError(`Invalid publications on ${node} API ${id}`); }
            server.api = server.api.map((api) => { return api.id === id ? { ...api, publishes: [...(api.publishes ?? []), ...publishes] } : api; });
        }
    }
}

function addRoute(servers, origin, stream, route, brokerApi) {
    if (!route) { return; }
    const api = route.viaApi ?? origin.api?.find((entry) => { return entry.id === brokerApi; })?.id;
    for (const id of route.to.filter((target) => { return target !== origin.id; })) {
        const target = servers.get(id);
        target.fan_in.push({ from: origin.id, name: stream.path, ...(api && { api }) });
        origin.fan_out.push({ name: stream.path, to: id });
    }
}

function publicationApi(publications, path, viaApi) {
    return Object.entries(publications).find(([name, entries]) => {
        return (!viaApi || viaApi === name) && entries.some(({ name: pattern }) => {
            return zipped(pattern).some((part) => { return fits(part, path); });
        });
    })?.[0];
}

function addExternalRoutes(servers, primary, stream, route, declarations) {
    if (!route) { return; }
    for (const [id, publications] of Object.entries(declarations)) {
        if (id !== primary) {
            const api = publicationApi(publications, stream.path, route.viaApi);
            if (api) { addRoute(servers, servers.get(id), stream, { ...route, viaApi: api }); }
        }
    }
}

function deliveryApi(plane, objectOwners, origin, path) {
    const { addressApi = 'plant', brokerApi = 'bus' } = plane.deployment ?? {};
    const owns = Object.entries(objectOwners).some(([object, owner]) => {
        return owner === origin.id && (path === object || path.startsWith(`${object}/`));
    });
    return owns && origin.api?.some(({ id }) => { return id === addressApi; }) ? addressApi : brokerApi;
}

function brokerServices(servers, document) {
    const plane = document.controlPlane;
    const { addressApi = 'plant', brokerApi = 'bus' } = plane.deployment ?? {};
    for (const { id } of plane.nodes) {
        const server = servers.get(id);
        const peer = server.profile && profileDefinitionFor(document, server).modules?.message_bus?.peerService;
        const port = peer?.nodePort ?? plane.brokerService?.nodePort;
        const address = server.api?.find(({ id: api }) => { return api === addressApi; });
        if (port && address && !server.api.some(({ id: api }) => { return api === brokerApi; })) {
            const { hostname } = new URL(address.url);
            server.api = [...server.api, { id: brokerApi, url: `amqp://${hostname}:${port}` }];
        }
    }
}

function routeServers(declarations, objectOwners) {
    const servers = new Map(declarations.map((server) => {
        if (Object.hasOwn(server, 'fan_in') || Object.hasOwn(server, 'fan_out')) {
            throw new TypeError(`Server ${server.id} cannot declare flows alongside control readers`);
        }
        return [server.id, { ...server, fan_in: [], fan_out: [], objects: [...(server.objects ?? [])] }];
    }));
    for (const [path, id] of Object.entries(objectOwners)) {
        const server = servers.get(id);
        if (!server) { throw new TypeError(`Unknown owner ${id} for ${path}`); }
        if (!server.objects.includes(path)) { server.objects.push(path); }
    }
    return servers;
}

/** Derive the static transport view used by runtime and broker plan consumers. */
export default function projectCollectionRoutes(document) {
    if (document.controlPlane?.readers === undefined) { return document; }
    const { readers, delivery, objectOwners, externalPublications, events } = resolveCollection(document);
    const servers = routeServers(document.servers, objectOwners);
    brokerServices(servers, document);
    addPublications(servers, externalPublications);
    for (const { eligible: [primary], streams } of readers) {
        const origin = servers.get(primary);
        for (const stream of streams.filter(({ from }) => { return typeof from === 'string'; })) {
            const { from, path: name, mapping, sampling } = stream;
            origin.fan_in.push({ from, name, ...(mapping !== undefined && { mapping }), ...(sampling !== undefined && { sampling }) });
            const route = delivery[stream.id];
            addRoute(servers, origin, stream, route, deliveryApi(document.controlPlane, objectOwners, origin, stream.path));
            addExternalRoutes(servers, primary, stream, route, externalPublications);
        }
    }
    return { ...document, ...(document.namespace && { namespace: streamNamespace(document) }),
        servers: [...servers.values()], eventDelivery: events };
}
