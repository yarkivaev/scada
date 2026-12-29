import { readFileSync } from 'node:fs';
import { basename } from 'node:path';

const modules = [
    'catalogReconciler.js', 'classifyGate.js', 'classifyLoop.js', 'classifyWatermark.js',
    'classifyFederation.js', 'classifyShovels.js', 'supervisorReplica.js', 'stagingClassifyCheckpoint.js',
    '../deploymentPatch.js', '../reconcileDeployments.js',
    '../../management/kubeServiceAccount.js', '../../management/serveReconciliation.js',
    '../../messaging/rabbitmq/reconcile.js',
    '../../../application/control/assignmentHold.js', '../../../application/control/catalog.js', '../../../application/control/controlClient.js',
    '../../../application/control/controller.js', '../../../application/control/controlStore.js',
    '../../../application/control/jsonAssignments.js', '../../../application/control/periodicReconciliation.js',
    '../../../application/control/reconcileStoredChoice.js', '../../../application/control/schedule.js'
];

function mountedSource(name) {
    const source = readFileSync(new URL(name, import.meta.url), 'utf8');
    return source.replace(/^(?<declaration>import[^\n]+from )'(?<path>\.\.\/[^']+)'/gmu, (_match, declaration, path) => {
        return `${declaration}'./${basename(path)}'`;
    });
}

/** Build a self-contained controller for images that may have an older runtime. */
export function reconciliationBundle(rules, { apply = false, catalogSecret, port = '8091', delayMs = '60000' } = {}) {
    const files = Object.fromEntries(modules.map((name) => { return [basename(name), mountedSource(name)]; }));
    files['rules.json'] = typeof rules === 'string' ? rules : JSON.stringify(rules);
    return { catalogSecret, port, delayMs, apply: String(apply === true || apply === 'true'), files };
}
