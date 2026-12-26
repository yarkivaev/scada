import { schedulerKey, unifiedKey } from './names.js';
import { inspectLifecycle } from './lifecycle.js';
import { createHash } from 'node:crypto';
import { change, ready } from './patch.js';

const secrets = '/api/v1/namespaces/scada-edge/secrets';

function catalogSecret(catalog) {
    const content = JSON.stringify(catalog);
    const hash = createHash('sha256').update(content).digest('hex');
    return { apiVersion: 'v1', kind: 'Secret', immutable: true,
        metadata: { name: `edge-fleet-catalog-${hash.slice(0, 32)}` },
        data: { 'catalog.json': Buffer.from(content).toString('base64') } };
}

async function stage(request, resource) {
    try { await request(secrets, 'POST', resource); }
    catch (error) {
        if (error.code !== 'HTTP409') { throw error; }
        const existing = await request(`${secrets}/${resource.metadata.name}`);
        if (!existing.immutable || existing.data['catalog.json'] !== resource.data['catalog.json']) { throw error; }
    }
}

function endpoint(key) {
    const [namespace, kind, name] = key.split('/');
    return `/apis/apps/v1/namespaces/${namespace}/${kind.toLowerCase()}s/${name}`;
}

async function missing(request, secret) {
    try {
        const live = await request(`${secrets}/${secret.metadata.name}`);
        if (!live.immutable || live.data['catalog.json'] !== secret.data['catalog.json']) {
            throw Object.assign(new Error('Catalog conflict'), { code: 'CatalogConflict' });
        }
        return false;
    } catch (error) {
        if (error.code === 'HTTP404') { return true; }
        throw error;
    }
}

async function existingMount(request, live, secret, row) {
    const mounted = live.spec.template.spec.volumes.find(volume => { return volume.name === 'catalog'; })?.secret?.secretName;
    if (mounted?.startsWith('edge-control-catalog-')) {
        const old = await request(`${secrets}/${mounted}`).catch(error => {
            if (error.code !== 'HTTP404') { throw error; }
            return null;
        });
        if (old?.immutable && old.data['catalog.json'] === secret.data['catalog.json']) {
            const update = change(live, row);
            if (update) { return { key: row.key, patch: update, wave: 'controller' }; }
            return ready(live, row.disabled) ? null : { key: row.key, wait: true };
        }
    }
    return undefined;
}

async function inspectController(request, row, catalog) {
    const live = await request(endpoint(row.key));
    if (row.key === unifiedKey && live.spec.template.spec.containers[0].image !== row.images.controller) {
        throw Object.assign(new Error('Controller release required'), { code: 'ControllerReleaseRequired' });
    }
    if (row.key === unifiedKey && !ready(live)) { return { key: row.key, wait: true }; }
    const secret = catalogSecret(catalog);
    const existing = await existingMount(request, live, secret, row);
    if (existing !== undefined) { return existing; }
    const patch = change(live, row, secret.metadata.name);
    if (patch || await missing(request, secret)) { return { key: row.key, patch, secret, wave: 'controller' }; }
    if (!ready(live, row.disabled)) { return { key: row.key, wait: true }; }
    return null;
}

async function applications(request, rows) {
    const resources = await Promise.all(rows.map(row => { return request(endpoint(row.key)); }));
    for (const [index, row] of rows.entries()) {
        const resource = resources[index];
        const patch = change(resource, row);
        if (patch) { return { key: row.key, patch, wave: 'application' }; }
        if (!ready(resource, row.disabled)) { return { key: row.key, wait: true }; }
    }
    return null;
}

export function adapter(request, safe, scopes = [], prefix = 'scada.io') {
    return {
        safe,
        async inspect(desired, node) {
            const rows = desired.nodes[node];
            const control = rows.find(row => { return row.key === schedulerKey || row.key === unifiedKey; });
            const action = await inspectController(request, control, desired.catalog);
            return action ?? await inspectLifecycle(request, desired.lifecycle?.[node] ?? {}, scopes, prefix) ?? applications(request, rows.filter(row => { return row !== control; }));
        },
        async apply({ key, patch, secret, path, method, body }) {
            if (path) { await request(path, method, body); return; }
            if (secret) { await stage(request, secret); }
            if (patch) { await request(endpoint(key), 'PATCH', patch); }
        }
    };
}
