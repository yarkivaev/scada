import { createHash } from 'node:crypto';

export function ensure(value, code = 'InvalidPlan') {
    if (!value) { throw Object.assign(new Error(code), { code }); }
}

export function keys(row, allowed) {
    ensure(row && typeof row === 'object' && !Array.isArray(row) && Object.keys(row).every(key => { return allowed.includes(key); }));
}

export function label(value) {
    return typeof value === 'string' && /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u.test(value);
}

export function scoped(plan) {
    ensure(plan.namespace === 'scada-edge' && label(plan.id) && plan.id.length <= 40 &&
        typeof plan.image === 'string' && /^[\w./:-]+@sha256:[a-f0-9]{64}$/u.test(plan.image));
}

export function hash(value) {
    return createHash('sha256').update(JSON.stringify(value)).digest('hex');
}

export async function lookup(request, path) {
    try { return await request(path); }
    catch (error) {
        if (error.code !== 'HTTP404') { throw error; }
        return null;
    }
}

export function patchFor(resource) {
    ensure(resource.metadata.resourceVersion && !resource.metadata.deletionTimestamp, 'MissingVersion');
    return [{ op: 'test', path: '/metadata/resourceVersion', value: resource.metadata.resourceVersion }];
}

export function subset(actual, expected) {
    if (!expected || typeof expected !== 'object') { return actual === expected; }
    if (Array.isArray(expected) && actual?.length !== expected.length) { return false; }
    return Boolean(actual) && Object.entries(expected).every(([key, value]) => { return subset(actual[key], value); });
}
