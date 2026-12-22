import deploymentTemplate from './deploymentTemplate.js';
import { holdersFrom } from './highAvailability/classifyShovels.js';
import projectClassification from './projectClassification.js';

function localMachines(ids, rule) {
    const pattern = new RegExp(rule.homePattern, 'u');
    const nodes = ids.filter((id) => { return id.startsWith(rule.homePrefix); });
    if (nodes.length < 2) { throw new TypeError(rule.minimumError); }
    return nodes.map((home) => {
        if (!pattern.test(home)) { throw new TypeError(deploymentTemplate(rule.targetError, { home })); }
        return { machine: rule.machinePrefix + home.at(-1), home, eligibleNodes: [...ids], area: rule.homeArea };
    });
}

function remoteMachines(ids, rule) {
    const eligibleNodes = ids.filter((id) => { return rule.remoteEligible.includes(id); });
    return rule.remoteMachines.map((machine) => {
        return { machine, home: rule.remoteHome, eligibleNodes, area: rule.remoteArea };
    });
}

/** Project classification tasks with the installation's declared home and spare groups. */
export function configuredClassification(policy, calculatePlacement) {
    const { classification: rule } = policy;
    return {
        plan(ids, brokers, central, holders = {}) {
            return projectClassification(localMachines(ids, rule), { ...rule, brokers, central, holders });
        },
        forControl(plant, config) {
            const central = plant.servers.find(({ id }) => { return id === policy.central; })
                ?.api.find(({ id }) => { return id === policy.brokerApi; })?.url;
            if (!central) { throw new TypeError(rule.centralError); }
            const ids = config.nodes.map(({ id }) => { return id; });
            const declarations = [...localMachines(ids, rule), ...remoteMachines(ids, rule)].map(({ area, ...item }) => {
                return { ...item, placement: calculatePlacement(config, area, item.home, ids) };
            });
            const brokers = Object.fromEntries(config.nodes.map(({ id, brokerEndpoint }) => { return [id, brokerEndpoint]; }));
            return projectClassification(declarations, { ...rule, brokers, central,
                holders: { ...holdersFrom(config.classifyRecord ?? {}), ...config.classificationHolders } });
        }
    };
}

function location(server, service) {
    const endpoint = server.api?.find(({ id }) => { return id === service; });
    if (!endpoint?.url) { return []; }
    const url = new URL(endpoint.url);
    return [[server.id, `${url.protocol}//${url.host}`]];
}

/** Resolve the peer directory behind an enabled classification service. */
export function classificationEnvironment(policy) {
    return function environment(target, document) {
        if (!document?.[policy.section]?.enabled) { return {}; }
        const peers = Object.fromEntries((document.servers || []).flatMap((server) => { return location(server, policy.service); }));
        return deploymentTemplate(policy.values, { target, peers });
    };
}

/** Project classifier chart values using the declared profile and config renderer. */
export function configuredSupervisor(policy, render) {
    return function supervisor(config, node, machines = null) {
        const home = node.id.startsWith(policy.homePrefix);
        const targetMachine = policy.machinePrefix + node.id.at(-1);
        const defaults = home ? [targetMachine] : [];
        const selected = machines?.length ? [...new Set(machines)] : defaults;
        const credentials = home ? policy.homeSecret : policy.deliverySecret;
        const env = Object.fromEntries(policy.secretKeys.map((key) => { return [key, { valueFrom: { secretKeyRef: { name: credentials, key } } }]; }));
        return { chart: policy.chart, release: policy.releases[node.id] ?? policy.defaultRelease, values: {
            image: config.supervisorImage ?? null, config: render(node.id, false, selected, policy.checkpoint),
            writerEpoch: config.writerEpoch, machines: selected, env, history: { retentionDays: config.historyRetentionDays }
        } };
    };
}
