/**
 * Reconciles collector assignments from a mounted catalog.
 *
 * The controller identity can write assignments and the leader key, not the
 * catalog key. The desired catalog is therefore a file, and collector tasks
 * stay separate from classification.
 *
 * {{{
 * withCatalog(store, { version: 'v', nodes: [], tasks: [] })
 * }}}
 */
import fs, { existsSync, realpathSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { clientFromEnv } from '../../../application/control/controlClient.js';
import controller from '../../../application/control/controller.js';
import controlStore from '../../../application/control/controlStore.js';
import { visible } from './classifyGate.js';
import { openClassify } from './classifyLoop.js';
import { classifierFederation, federationOwnership } from './classifyFederation.js';
import { reconcileRabbitmqFederation } from '../../messaging/rabbitmq/reconcile.js';
import { applyShovels } from './classifyShovels.js';

/** Collector tasks only. A classification adapter must not reach a collector. */
export function readable(catalog, managedAdapter = 'supervisor-classify') {
    const tasks = catalog.tasks.filter((task) => { return task.spec?.adapter !== managedAdapter; });
    return { ...catalog, tasks };
}

/** Read path that substitutes the mounted catalog for the stored one. */
export function withCatalog(store, catalog, managedAdapter) {
    const selected = readable(catalog, managedAdapter);
    return { ...store, async read() { const view = await store.read(); return visible({ ...view, catalog: selected }); } };
}

async function brokerFederation(record, rules) {
    const base = process.env.RABBITMQ_MANAGEMENT;
    if (!base || !rules.mesh) { return; }
    const endpoints = JSON.parse(process.env.CONTROL_BROKER_ENDPOINTS || '{}');
    const options = { base, username: process.env.RABBITMQ_USERNAME || 'guest',
        password: process.env.RABBITMQ_PASSWORD || 'guest', vhost: '/' };
    await reconcileRabbitmqFederation(classifierFederation(process.env.CONTROL_NODE_ID, endpoints, rules), { ...options, ...federationOwnership(rules, process.env.CONTROL_NODE_ID) });
    await applyShovels(record, endpoints, { ...options, nodeId: process.env.CONTROL_NODE_ID,
        central: process.env.CONTROL_CENTRAL_BUS || 'amqp://central.invalid' }, rules);
}

export function startCatalogController() {
    if (!process.env.CONTROL_NODE_ID || !process.env.CONTROL_CATALOG_FILE) { throw new Error('Catalog reconciler requires a node id and catalog file'); }
    const catalog = JSON.parse(fs.readFileSync(process.env.CONTROL_CATALOG_FILE, 'utf8'));
    const rules = process.env.CONTROL_CLASSIFY_RULES && JSON.parse(fs.readFileSync(process.env.CONTROL_CLASSIFY_RULES, 'utf8'));
    const call = clientFromEnv(process.env);
    const raw = controlStore(call, process.env.CONTROL_PREFIX);
    const host = controller(withCatalog(raw, catalog, rules?.managedAdapter), process.env.CONTROL_NODE_ID, { clockSkewMs: Number(process.env.CONTROL_CLOCK_SKEW_MS ?? 5000), replacementDelayMs: Number(process.env.CONTROL_REPLACEMENT_DELAY_MS ?? 30000), onError(error) { process.stderr.write(`catalog reconciler: ${error.name}\n`); } });
    const gate = rules ? openClassify({ env: process.env, call, rules, read: () => { return raw.read(); },
        prefix: process.env.CONTROL_PREFIX, namespace: process.env.CONTROL_CLASSIFY_APPLY === 'true' ? rules.namespace : undefined,
        federate(record) { return brokerFederation(record, rules); } }) : { stop() { return undefined; } };
    for (const signal of ['SIGTERM', 'SIGINT']) { process.once(signal, () => { void host.stop(); gate.stop(); }); }
}

if (process.argv[1] && existsSync(process.argv[1]) && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href) {
    try { startCatalogController(); } catch (error) { process.stderr.write(`catalog reconciler: ${error.name}\n`); process.exitCode = 1; }
}
