import { brokerStreamRoutes } from './brokerTopology.js';
import deploymentTemplate from './deploymentTemplate.js';

function routeBindings(row, policy) {
    const machine = row.name.split('/')[policy.pathIndex];
    const device = machine?.replace(policy.machinePrefix, policy.devicePrefix);
    return { name: row.name, machine, device };
}

function compileRule(rule, bindings, row) {
    const route = deploymentTemplate(rule.route, bindings);
    const metrics = rule.metrics ?? (rule.mappingKeys && Object.keys(row.mapping));
    if (!metrics) { return route; }
    return { ...route, keys: metrics.map((metric) => { return deploymentTemplate(rule.key, { ...bindings, metric }); }) };
}

/** Project broker route keys from declared publisher, protocol and adapter policies. */
export default function configuredBrokerRoutes(policy, identifyAdapter) {
    return function routes(source) {
        return brokerStreamRoutes(source, { service: policy.service,
            passive(row) {
                const { contract } = row;
                if (!Object.hasOwn(policy.publishers, contract)) {
                    throw new Error(deploymentTemplate(policy.contractError, { contract: String(contract) }));
                }
                return compileRule(policy.publishers[contract], routeBindings(row, policy), row);
            },
            local(row) {
                const selected = policy.protocols.find(({ prefix }) => { return row.from.startsWith(prefix); });
                const rule = selected ?? policy.adapters[identifyAdapter(row)];
                return compileRule(rule, routeBindings(row, policy), row);
            } });
    };
}
