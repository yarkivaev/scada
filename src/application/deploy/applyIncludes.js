import mergeDocuments from './mergeDocuments.js';

function readServers(paths, readIncluded) {
    if (!Array.isArray(paths) || paths.length === 0
        || paths.some((path) => { return typeof path !== 'string' || path.trim() === ''; })) {
        throw new TypeError('serverIncludes must be a non-empty list of paths');
    }
    const ids = new Set();
    return paths.map((path) => {
        const server = readIncluded(path);
        if (!Object.hasOwn(server, 'id') || typeof server.id !== 'string' || server.id.trim() === '') {
            throw new TypeError(`${path} must define a server id`);
        }
        if (ids.has(server.id)) {
            throw new TypeError(`duplicate server id ${server.id} in ${path}`);
        }
        ids.add(server.id);
        return server;
    });
}

/**
 * Loads `include` entries, then overlays the rest of the document.
 * `serverIncludes` supplies the overlay's server list from individual files.
 *
 * @param {object} parsed - one parsed file
 * @param {Function|undefined} load - file reader
 * @param {string[]} stack - includes already being read
 * @param {Function} read - document reader
 * @returns {object} combined document
 * @example
 *   applyIncludes({ include: ['maps.yaml'] }, () => { return 'mappings: {}\n'; }, [], readDocument);
 */
export default function applyIncludes(parsed, load, stack, read) {
    const hasIncludes = Object.hasOwn(parsed, 'include');
    const hasServerIncludes = Object.hasOwn(parsed, 'serverIncludes');
    if (!hasIncludes && !hasServerIncludes) {
        return parsed;
    }
    if (typeof load !== 'function') {
        throw new Error('system document include needs a reader');
    }
    const { include, serverIncludes, ...rest } = parsed;
    function readIncluded(name) {
        if (stack.includes(name)) {
            throw new Error(`system document include cycles ${name}`);
        }
        return read(load(name), load, stack.concat(name));
    }
    const listed = hasIncludes ? [include].flat() : [];
    const catalog = listed.reduce((acc, name) => { return mergeDocuments(acc, readIncluded(name)); }, {});
    if (hasServerIncludes) {
        if (Object.hasOwn(rest, 'servers')) {
            throw new TypeError('serverIncludes cannot be combined with inline servers');
        }
        rest.servers = readServers(serverIncludes, readIncluded);
    }
    return mergeDocuments(catalog, rest);
}
