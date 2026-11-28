function checkDeclarations(declarations, ports) {
    if (!Array.isArray(declarations) || !declarations.length) { throw new TypeError('Deployment stages must be a nonempty list'); }
    const known = new Set();
    for (const { id } of declarations) {
        if (typeof id !== 'string' || !id) { throw new TypeError('Deployment stage id is required'); }
        if (known.has(id)) { throw new TypeError(`Duplicate deployment stage ${id}`); }
        if (!Object.hasOwn(ports, id) || typeof ports[id] !== 'function') {
            throw new TypeError(`Unknown deployment stage binding ${id}`);
        }
        known.add(id);
    }
}

/** Assemble ordered releases from declarative identity and caller-provided stage values. */
export default function buildDeploymentStages(declarations, { common = {}, defaults = {}, ports }) {
    checkDeclarations(declarations, ports);
    return declarations.flatMap(({ id, inheritValues = true, ...declaration }) => {
        const binding = ports[id]();
        if (binding === null) { return []; }
        const { values, ...options } = binding;
        return [{ ...common, id, ...declaration, ...options, values: { ...(inheritValues ? defaults : {}), ...values } }];
    });
}
