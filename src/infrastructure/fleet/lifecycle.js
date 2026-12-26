import { assetRules, inspectAsset, validateAsset } from './assets.js';
import { databaseRules, inspectDatabase, validateDatabase } from './database.js';
import { inspectVolume, validateVolume, volumeRules } from './volume.js';
import { ensure, hash, keys } from './guards.js';

const handlers = {
    assets: [validateAsset, assetRules, inspectAsset],
    volumes: [validateVolume, volumeRules, inspectVolume],
    databases: [validateDatabase, databaseRules, inspectDatabase]
};

function entries(section) {
    keys(section, Object.keys(handlers));
    return Object.entries(handlers).flatMap(([type, [validate, rules, inspect]]) => {
        const plans = section[type] ?? [];
        ensure(Array.isArray(plans) && plans.length <= 32);
        return plans.map(plan => {
            validate(plan);
            const key = `${plan.namespace}/${plan.kind ?? 'Job'}/${plan.name ?? plan.id}`;
            const scope = type === 'assets' ? key : hash(type === 'volumes' ? { ...plan, action: 'migrate' } : plan);
            return { type, key, scope, rules, inspect, plan };
        });
    });
}

export function lifecycle(body, section) {
    if (section === undefined) { return; }
    keys(section, Object.keys(body.nodes));
    for (const [node, value] of Object.entries(section)) {
        const rows = entries(value);
        ensure(rows.length && new Set(rows.map(row => { return row.key; })).size === rows.length, 'DuplicateObject');
        const names = new Set();
        for (const { type, key, plan } of rows) {
            ensure(type !== 'assets' || !body.nodes[node].some(row => { return row.key === key; }), 'OverlappingOwnership');
            for (const name of type === 'volumes' ? [plan.source, plan.backup, plan.target, plan.id] : []) {
                ensure(!names.has(name), 'OverlappingTransfers');
                names.add(name);
            }
        }
    }
    if (Object.keys(section).length) { body.lifecycle = section; }
}

export function grants(section = {}) {
    const rows = entries(section);
    return { scopes: rows.map(row => { return row.scope; }), extra: rows.flatMap(row => { return row.rules(row.plan); }) };
}

export async function inspectLifecycle(request, section, scopes, prefix) {
    const rows = entries(section);
    ensure(rows.every(row => { return scopes.includes(row.scope); }), 'EnrollmentRequired');
    for (const { plan, inspect, key, type } of rows) {
        try {
            // eslint-disable-next-line no-await-in-loop -- inspect in dependency order and stop at the first action
            const action = await inspect(request, plan, prefix);
            if (action) { return { ...action, wave: type === 'assets' ? 'application' : 'maintenance' }; }
        } catch (error) { throw Object.assign(error, { code: `${key} ${error.code ?? 'InspectionFailed'}` }); }
    }
    return null;
}
