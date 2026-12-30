import { readFileSync } from 'node:fs';
import validateCatalog from '../../../application/control/catalog.js';
import { clientFromEnv } from '../../../application/control/controlClient.js';
import { reconcile } from '../../../application/control/controller.js';
import controlStore from '../../../application/control/controlStore.js';
import periodicReconciliation from '../../../application/control/periodicReconciliation.js';
import { withCatalog } from './catalogReconciler.js';
import { openControlObservation } from '../../management/controlObservation.js';
import { assignmentProjection } from './assignmentProjection.js';
import { openClassify } from './classifyLoop.js';

function observationPort(env) {
    const port = Number(env.CONTROL_OBSERVATION_PORT);
    if (env.CONTROL_OBSERVATION_PORT && (!Number.isInteger(port) || port < 1 || port > 65535 || port === Number(env.CONTROL_CLASSIFY_PORT))) {
        throw new Error('Invalid observation port');
    }
    return port;
}

function maintenance(path) {
    if (!path) { return null; }
    try {
        const text = readFileSync(path, 'utf8');
        return text.length <= 2048 ? JSON.parse(text) : null;
    } catch {
        // An absent or invalid request cannot interrupt normal scheduling or a committed hold.
        return null;
    }
}

/** Keep assignment and permit processing independent of broker management. */
export function prepareCatalog(env) {
    const catalog = validateCatalog(JSON.parse(readFileSync(env.CONTROL_CATALOG_FILE, 'utf8')));
    const rules = JSON.parse(readFileSync(env.CONTROL_CLASSIFY_RULES, 'utf8'));
    const node = env.CONTROL_NODE_ID;
    if (!catalog.nodes.some(({ id }) => { return id === node; }) || !Array.isArray(rules.groups)
        || rules.checkpointRehearsal || !Number.isInteger(Number(env.CONTROL_CLASSIFY_PORT))
        || Number(env.CONTROL_CLASSIFY_PORT) < 1 || Number(env.CONTROL_CLASSIFY_PORT) > 65535) {
        throw new Error('Invalid managed catalog');
    }
    const apply = env.CONTROL_CLASSIFY_APPLY === 'true';
    if (apply && (!rules.namespace || !Object.keys(rules.local?.[node] ?? {}).length)) {
        throw new Error('Missing classifier deployment scope');
    }
    const port = observationPort(env);
    const call = clientFromEnv(env);
    const raw = controlStore(call, env.CONTROL_PREFIX, { assignmentsOnly: true });
    const store = withCatalog(raw, catalog, rules.managedAdapter);
    const timing = { clockSkewMs: Number(env.CONTROL_CLOCK_SKEW_MS ?? 5000), replacementDelayMs: Number(env.CONTROL_REPLACEMENT_DELAY_MS ?? 30000) };
    return function start({ schedule, classify, onAssignmentSnapshot }) {
        const observer = port && openControlObservation({
            port, keyPrefix: env.CONTROL_PREFIX,
            onError(error) { process.stderr.write(`control observation: ${error.name}\n`); }
        }, env);
        const prefix = env.CONTROL_PREFIX;
        const projection = assignmentProjection({ call, prefix, read: raw.read, classify, onAssignmentSnapshot });
        const gate = openClassify({ env, call, rules, namespace: apply ? rules.namespace : undefined, read: projection.read, prefix }, projection.classify);
        const host = periodicReconciliation(schedule(() => { return reconcile(store, node, { ...timing, hold: maintenance(env.CONTROL_ASSIGNMENT_HOLD_FILE) }); }), {
            intervalMs: 5000, onError(error) { process.stderr.write(`catalog reconciler: ${error.name}\n`); }
        });
        return {
            stop() {
                const closed = observer && new Promise((resolve) => { observer.close(resolve); });
                return Promise.all([closed, host.stop(), gate.stop(), projection.stop?.()]);
            }
        };
    };
}
