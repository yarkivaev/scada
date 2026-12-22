import { localOwner } from './collectionPlacement.js';

function eventRoute({ id, type, node, machine, api, path }, route, owners) {
    const home = route.localState && localOwner(owners, machine);
    const to = home && !route.to.includes(home) ? [...route.to, home] : route.to;
    const viaApi = route.viaApi ?? api;
    return { id, type, node, machine, ...(path !== undefined && { path }), to, ...(viaApi && { viaApi }) };
}

function pushRoutes(stream, route, machines, owners, servers) {
    const { api } = stream.source;
    const assigned = stream.path ? [stream.path] : [...machines.keys()];
    return assigned.flatMap((machine) => {
        const node = localOwner(owners, machine) ?? machines.get(machine);
        if (!node || (api && !servers.get(node)?.api?.some(({ id }) => { return id === api; }))) { return []; }
        return [eventRoute({ id: stream.output ?? stream.id, type: stream.type, node, machine, api }, route, owners)];
    });
}

export function readerEvents(readers, deliverable, delivery, owners) {
    return readers.filter(({ output }) => { return output !== undefined; }).flatMap((reader) => {
        const { output, eligible, streams } = reader;
        const type = deliverable.get(output)?.type;
        if (!type) { throw new TypeError(`Unknown event output ${output} for reader ${reader.id}`); }
        if (!Object.hasOwn(delivery, output)) { return []; }
        return streams.flatMap(({ path }) => {
            return eligible.map((node) => { return eventRoute({ id: output, type, node, machine: path }, delivery[output], owners); });
        });
    });
}

export function eventRoutes({ document, streams, outputs, delivery, owners, workloads }) {
    const machines = new Map(Object.entries(owners));
    for (const { assignments } of Object.values(workloads)) {
        for (const { machines: selected, nodes: [primary], scope } of assignments) {
            const paths = scope ? [scope] : selected.map(({ path }) => { return path; });
            paths.forEach((path) => { if (!machines.has(path)) { machines.set(path, primary); } });
        }
    }
    const servers = new Map(document.servers?.map((server) => { return [server.id, server]; }));
    const processing = Object.entries(outputs).filter(([id]) => { return Object.hasOwn(delivery, id); }).flatMap(([id, { type, path, producers }]) => {
        return producers.flatMap(({ machine, nodes }) => {
            return nodes.map((node) => { return eventRoute({ id, type, node, machine, path }, delivery[id], owners); });
        });
    });
    const pushed = [...streams.values()].filter(({ source, output, id }) => {
        return source.mode === 'push' && Object.hasOwn(delivery, output ?? id);
    }).flatMap((stream) => { return pushRoutes(stream, delivery[stream.output ?? stream.id], machines, owners, servers); });
    return [...processing, ...pushed];
}
