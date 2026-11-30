import { treePaths } from './expandNamespace.js';

function machinePath(paths, machine) {
    const matches = paths.filter((path) => { return path === machine || path.split('/').at(-1) === machine; });
    if (matches.length !== 1) { throw new TypeError(`Invalid local state machine ${machine}`); }
    return matches[0];
}

function placementEntries(placements) {
    if (!placements || typeof placements !== 'object' || Array.isArray(placements)) {
        throw new TypeError('Local state placements must be a map');
    }
    return Object.entries(placements);
}

export function placementMap(document, servers) {
    const placements = document.controlPlane?.localState?.placements;
    if (placements === undefined) { return document.objectOwners ?? {}; }
    const paths = treePaths(document.namespace);
    const owners = new Map(Object.entries(document.objectOwners ?? {}));
    for (const [node, machines] of placementEntries(placements)) {
        if (!servers.has(node) || !Array.isArray(machines) || machines.length === 0) {
            throw new TypeError(`Invalid local state placement on ${node}`);
        }
        for (const machine of machines) {
            const path = machinePath(paths, machine);
            if (owners.has(path)) { throw new TypeError(`Duplicate local state machine ${machine}`); }
            owners.set(path, node);
        }
    }
    return Object.fromEntries(owners);
}

export function localOwner(owners, path) {
    if (path === undefined) { return undefined; }
    return Object.entries(owners).filter(([prefix]) => { return path === prefix || path.startsWith(`${prefix}/`); })
        .sort(([left], [right]) => { return right.length - left.length; })[0]?.[1];
}

export function localStateReference(value) {
    return value?.$ref === 'localState' && Object.keys(value).length === 1;
}
