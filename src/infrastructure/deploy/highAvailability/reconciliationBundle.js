import { readFileSync } from 'node:fs';

const modules = [
    'catalogReconciler.js', 'classifyGate.js', 'classifyLoop.js', 'classifyWatermark.js',
    'classifyFederation.js', 'classifyShovels.js', 'supervisorReplica.js'
];

/** Build the mounted controller bundle with its deployment-specific rules. */
export function reconciliationBundle(rules, { apply = false, catalogSecret, port = '8091', delayMs = '60000' } = {}) {
    const files = Object.fromEntries(modules.map((name) => {
        return [name, readFileSync(new URL(name, import.meta.url), 'utf8')];
    }));
    files['rules.json'] = typeof rules === 'string' ? rules : JSON.stringify(rules);
    return { catalogSecret, port, delayMs, apply: String(apply === true || apply === 'true'), files };
}
