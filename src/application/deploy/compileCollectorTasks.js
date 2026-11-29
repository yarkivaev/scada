import { createHash } from 'node:crypto';

function digest(value) {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

/** Bind a portable durable task to a deterministic source compatibility fingerprint. */
export function portableCollectorSpec(spec, identity) {
    return { ...spec, delivery: 'durable', stateVersion: 1, compatibilityKey: digest(identity) };
}

function declaredTasks(input, generation) {
    if (!Array.isArray(input?.collectorTasks)) { throw new TypeError('collectorTasks declarations required'); }
    const ids = new Set();
    return input.collectorTasks.map(({ taskId, spec }) => {
        if (typeof taskId !== 'string' || !taskId || ids.has(taskId) || typeof spec?.adapter !== 'string') {
            throw new TypeError('Invalid or duplicate collector task declaration');
        }
        ids.add(taskId);
        return { taskId, generation, specVersion: 1, spec: structuredClone(spec) };
    });
}

/** Compile source-derived descriptors to stable assignments or use explicitly declared identities. */
export default function compileCollectorTasks(input, { describe, identity } = {}, generation = 1) {
    if (!Array.isArray(input)) { return declaredTasks(input, generation); }
    return input.map((process) => {
        const spec = process.spec ? structuredClone(process.spec) : describe(process);
        return { taskId: `${spec.adapter}:${digest(process.identity ?? identity(spec)).slice(0, 20)}`, generation, specVersion: 1, spec };
    });
}
