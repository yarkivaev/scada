import { readFileSync } from 'node:fs';
import { databaseEnvironment } from './databaseSecurity.js';
import deploymentTemplate from './deploymentTemplate.js';

function aliases(machine, policy) {
    const pattern = new RegExp(policy.machinePattern, 'u');
    const match = pattern.exec(machine);
    if (!match) { return ''; }
    const { number } = match.groups;
    const rows = policy.topicRows.map((row) => { return deploymentTemplate(policy.machineAlias, { number, ...row }); }).join('\n');
    return deploymentTemplate(policy.routeAlias, { machine, aliases: rows });
}

/** Resolve an app checkpoint to its declared local endpoint. */
export function configuredObservationUrl(policy) {
    return function observation(node, home) {
        if (node.startsWith(policy.homePrefix)) { return home; }
        return policy.endpoints[node] ?? policy.fallback;
    };
}

function supervisorConfig(policy, text, observationUrl) {
    const clientPattern = new RegExp(policy.clientPattern, 'u');
    return function render(cluster, authenticatedMqtt = false, machines = null, checkpointUrl = observationUrl(cluster, policy.checkpointUrl)) {
        const selected = machines === null && cluster.startsWith(policy.homePrefix) ? policy.defaultMachines : (machines ?? []);
        return deploymentTemplate(text(policy.config), {
            client: cluster.replace(clientPattern, policy.clientPrefix), checkpointUrl,
            authentication: authenticatedMqtt ? policy.authenticatedMqtt : '',
            routing: selected.length ? selected.map((machine) => { return aliases(machine, policy); }).join('\n') : policy.emptyRouting,
            tags: text(policy.tags), phases: text(policy.phases).trim(),
            machines: selected.map((machine) => { return deploymentTemplate(policy.machine, { machine }); }).join(', ')
        });
    };
}

/** Materialize an explicit environment-to-key mapping for a shared Kubernetes Secret. */
export function secretEnvironment(name, keys) {
    return Object.fromEntries(Object.entries(keys).map(([variable, mapping]) => {
        const { key, optional } = typeof mapping === 'string' ? { key: mapping } : mapping;
        return [variable, { valueFrom: { secretKeyRef: { name, key, ...(optional !== undefined && { optional }) } } }];
    }));
}

/** Require a concrete startup history repair decision from deployment policy. */
export function startupHistoryPolicy(value) {
    if (typeof value !== 'boolean') { throw new TypeError('repairHistoryOnStart must be boolean'); }
    return value;
}

/** Render concrete site environment, Kubernetes objects and supervisor file assets. */
export function configuredSiteAssets(settings, base, repairPolicy = startupHistoryPolicy) {
    function text(file) { return readFileSync(new URL(file, base), 'utf8'); }
    const observationUrl = configuredObservationUrl(settings.observation);
    return {
        observationUrl,
        supervisorConfig: supervisorConfig(settings.supervisor, text, observationUrl),
        siteEnvironment(cluster, app, security) {
            const repairHistoryOnStart = repairPolicy(app.ingest.stomp.repairHistoryOnStart);
            const bindings = { app, number: cluster.at(-1), repairHistoryOnStart };
            const environment = deploymentTemplate(settings.apiEnvironment, bindings);
            return databaseEnvironment({ ...environment,
                ...secretEnvironment(app.api.secret, settings.apiSecretKeys ?? {}) }, security, app.api.secret);
        },
        siteObjects(namespace, app) { return deploymentTemplate(settings.apiObjects, { namespace, app }, { text }); }
    };
}
