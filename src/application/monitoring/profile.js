import { central } from './central.js';
import { coverage } from './coverage.js';
import { inventory } from './stages.js';
import { dashboards } from './views.js';
import { rules } from './rules.js';

function identifier(value) {
    if (typeof value !== 'string' || !/^[a-zA-Z0-9_.-]{1,96}$/u.test(value)) {
        throw new TypeError('Invalid monitoring identifier');
    }
    return value;
}

function roster(items) {
    if (!Array.isArray(items) || new Set(items).size < items.length) {
        throw new TypeError('Invalid or duplicate monitoring inventory');
    }
    return items.map(identifier);
}

function budget(value) {
    if (!Number.isSafeInteger(value) || value <= 0) {
        throw new RangeError('Expected a positive integer');
    }
    return value;
}

export function monitoring(input) {
    const basePath = input.basePath ?? '';
    if (typeof basePath !== 'string' || !/^(?:\/[a-zA-Z0-9_-]+)*$/u.test(basePath)) {
        throw new TypeError('Expected a local Grafana path');
    }
    const profile = {
        central: central(input.central), coverage: input.coverage ?? [],
        journalInstances: roster(input.journalInstances ?? []),
        stages: inventory(input.stages ?? []),
        basePath, site: identifier(input.site ?? input.id),
        routes: roster(input.routes ?? []), domains: roster(input.domains ?? []),
        edgeIds: roster(input.edgeIds ?? input.nodes),
        id: identifier(input.id), datasource: identifier(input.datasource),
        nodes: roster(input.nodes), devices: roster(input.devices ?? []),
        voters: roster(input.voters ?? []), machines: roster(input.machines ?? []),
        freshness: budget(input.freshness ?? 90), lag: budget(input.lag ?? 128),
        recovery: budget(input.recovery ?? 7200)
    };
    if (!profile.nodes.length || profile.id.length > 20) {
        throw new RangeError('Expected nodes and a short installation identifier');
    }
    if (profile.stages.some(entry => { return !profile.machines.includes(entry.machine); })) {
        throw new Error('Missing stage machine in inventory');
    }
    if (profile.journalInstances.some(id => { return !profile.nodes.includes(id); })) {
        throw new Error('Unknown journal instance');
    }
    return { dashboards: coverage(dashboards(profile), profile), rules: rules(profile) };
}
