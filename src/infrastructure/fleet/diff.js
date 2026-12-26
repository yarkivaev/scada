import { schedulerKey, unifiedKey } from './names.js';
import { execFileSync } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';
import { change, ready } from './patch.js';

export function differences(current, target) {
    function index(catalog) { return new Map(catalog.tasks.map(task => { return [task.taskId, task]; })); }
    const before = index(current);
    const after = index(target);
    return { from: current.version, to: target.version,
        added: [...after.keys()].filter(id => { return !before.has(id); }),
        removed: [...before.keys()].filter(id => { return !after.has(id); }),
        changed: [...after.keys()].filter(id => { return before.has(id) && !isDeepStrictEqual(before.get(id), after.get(id)); }) };
}

export function diff(desired, node) {
    if (!Object.hasOwn(desired.nodes, node)) { throw new Error('Unknown edge'); }
    function get(namespace, ...names) {
        const args = ['--context', node, '--request-timeout=8s', '-n', namespace, 'get', ...names, '-o', 'json'];
        return JSON.parse(execFileSync('kubectl', args, { maxBuffer: 16777216, timeout: 30000 }));
    }
    const namespaces = new Set(desired.nodes[node].map(row => { return row.key.split('/')[0]; }));
    const live = new Map();
    for (const space of namespaces) {
        for (const row of get(space, 'deployment,statefulset,daemonset').items) {
            live.set(`${space}/${row.kind}/${row.metadata.name}`, row);
        }
    }
    const controller = live.get(desired.nodes[node].some(row => { return row.key === unifiedKey; }) ? unifiedKey : schedulerKey);
    const mount = controller.spec.template.spec.volumes.find(volume => { return volume.name === 'catalog'; });
    const secret = get('scada-edge', 'secret', mount.secret.secretName);
    const catalog = JSON.parse(Buffer.from(secret.data['catalog.json'], 'base64'));
    const workloads = desired.nodes[node].map(row => {
        const resource = live.get(row.key);
        if (!resource) { return { key: row.key, missing: true }; }
        const patches = change(resource, row);
        return { key: row.key, ready: ready(resource, row.disabled), changes: patches?.slice(1) ?? [] };
    });
    return { node, revision: desired.revision, catalog: differences(catalog, desired.catalog), workloads };
}
