import { collectorConsumerTasks } from './collectorSourcePlan.js';
import deploymentTemplate from '../../infrastructure/deploy/deploymentTemplate.js';

function ownedPath(document, prefix, cluster) {
    const paths = Object.entries(document.objectOwners ?? {}).filter(([path, owner]) => {
        return owner === cluster && path.startsWith(prefix) && path.length > prefix.length;
    });
    if (paths.length > 1) { throw new TypeError(`Local consumer site ${cluster} owns multiple objects under ${prefix}`); }
    return paths[0]?.[0];
}

function withBatchDefaults(declarations, defaults) {
    const ids = new Set();
    return declarations.map(({ id, when, batchTarget, spec }) => {
        if (typeof id !== 'string' || !id || ids.has(id) || typeof spec?.adapter !== 'string' || !spec.adapter) {
            throw new TypeError('Invalid or duplicate consumer declaration');
        }
        ids.add(id);
        const configuration = batchTarget === undefined ? spec : {
            ...spec, [batchTarget]: { ...defaults, ...spec[batchTarget] }
        };
        return { id, when, spec: configuration };
    });
}

/** Resolve local task templates against the object and profile of their declared owner. */
export default function compileLocalConsumers(document, server, app, { generation = 1, bindings, validate } = {}) {
    const policy = document.controlPlane?.localConsumers;
    if (policy === undefined) { return []; }
    const { objectOwnerPrefix, consumers, batchDefaults = {} } = policy;
    if (typeof objectOwnerPrefix !== 'string' || !objectOwnerPrefix.endsWith('/') || !Array.isArray(consumers)) {
        throw new TypeError('Local consumers require an object owner prefix and declarations');
    }
    const cluster = server.id;
    const path = ownedPath(document, objectOwnerPrefix, cluster);
    if (!path) { return []; }
    const declarations = withBatchDefaults(consumers, batchDefaults);
    const context = { path, machine: path.slice(objectOwnerPrefix.length), cluster, server, app, document };
    const values = { ...context, ...bindings?.(context), ...deploymentTemplate(policy.bindings ?? {}, context) };
    validate?.(values);
    return collectorConsumerTasks(declarations, cluster, values, generation);
}
