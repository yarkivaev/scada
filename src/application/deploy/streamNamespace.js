import mergeDocuments from './mergeDocuments.js';

function typedPaths(nodes, prefix = '') {
    return (nodes ?? []).flatMap(({ id, type, nodes: children }) => {
        const path = prefix ? `${prefix}/${id}` : id;
        return [...(type ? [path] : []), ...typedPaths(children, path)];
    });
}

function signalBranches({ path, mapping }, source, mappings) {
    const resolved = typeof mapping === 'string' ? mappings[mapping] : mapping;
    const emitted = source?.signals ?? [];
    if (!Array.isArray(emitted) || emitted.some((id) => { return typeof id !== 'string' || !id || id.includes('/'); })) {
        throw new TypeError(`Invalid emitted signals at ${path}`);
    }
    const channels = [...new Set([...Object.keys(resolved ?? {}), ...emitted])].map((id) => { return { id }; });
    return path.split('/').reduceRight((children, id) => { return [{ id, ...(children.length && { nodes: children }) }]; }, channels);
}

/** Add the concrete branches and channels of named streams beneath explicitly typed equipment. */
export default function streamNamespace({ namespace, streams, mappings = {}, sources = {} }) {
    if (!namespace || !streams) { return namespace; }
    const objects = typedPaths(namespace);
    if (!objects.length) { return namespace; }
    const branches = Object.values(streams).flatMap((stream) => {
        const source = sources[stream?.source];
        const path = stream?.path;
        const belowObject = typeof path === 'string' && objects.some((object) => { return path === object || path.startsWith(`${object}/`); });
        return source?.mode !== 'push' && belowObject ? signalBranches(stream, source, mappings) : [];
    });
    return mergeDocuments({ namespace }, { namespace: branches }).namespace;
}
