import { validateCatalog } from '@yarkivaev/scada/control';
import { lifecycle } from './lifecycle.js';
import { unifiedKey } from './names.js';
import { hash } from './guards.js';

export function fleetPlan(catalog, nodes, section) {
    validateCatalog(catalog);
    if (catalog.nodes.length !== Object.keys(nodes).length) { throw new Error('Unexpected node inventory'); }
    for (const { id } of catalog.nodes) {
        const workloads = nodes[id];
        const controller = workloads.some(row => { return row.key === unifiedKey; }) ? 'edge-controller' : 'edge-control-controller';
        for (const key of [`Deployment/${controller}`, 'StatefulSet/edge-control-etcd', 'Deployment/edge-collector']) {
            if (!workloads.some(row => { return row.key === `scada-edge/${key}`; })) { throw new Error(`Missing ${key}`); }
        }
    }
    const body = { catalog, nodes };
    lifecycle(body, section);
    if (Buffer.byteLength(JSON.stringify(catalog)) > 950000) { throw new Error('Catalog exceeds Secret limit'); }
    return { ...body, revision: hash(body) };
}
