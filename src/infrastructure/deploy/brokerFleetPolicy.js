import { appendBrokerReplicas, brokerReplicaPlan } from './brokerReplicaTopology.js';
import { attachBrokerMesh, brokerEndpoint } from './brokerTopology.js';
import deploymentTemplate from './deploymentTemplate.js';

function pairsFor(machines, rules) {
    return rules.flatMap((rule) => {
        const rows = machines.filter(({ kind }) => { return kind === rule.kind; });
        const homes = rows.map((row) => { return deploymentTemplate(rule.leader, row); });
        return rows.map(({ id: machine }, index) => {
            return { machine, leader: homes[index], standby: rule.standby ?? homes[(index + 1) % homes.length] };
        });
    });
}

function streamPolicy(policy, machine, forwardOutbox) {
    const rule = policy.streams.find(({ prefix }) => { return machine.startsWith(prefix); }) ?? policy.defaultStreams;
    return deploymentTemplate(rule.templates, { machine, suffix: machine.slice(rule.prefix?.length ?? 0), forwardOutbox });
}

function landingBindings(result, machine, exchange, policy) {
    const rule = policy.restoreBindings;
    if (!rule || !machine.startsWith(rule.prefix)) { return []; }
    const queue = deploymentTemplate(rule.queue, { machine });
    const live = result.bindings.find(({ source, destination, routing_key: key }) => {
        return source === rule.source && destination === queue && key.endsWith(rule.keySuffix);
    });
    return live ? rule.metrics.map((metric) => {
        return { source: exchange, destination: queue, key: live.routing_key.replace('*', metric) };
    }) : [];
}

function attachReplicas(policy, pairs, document, node, result) {
    if (document.edgeControlPlane?.historyEnabled !== true) { return result; }
    const { brokerService, writerEpoch: epoch } = document.edgeControlPlane;
    const options = { ...policy.access, fallbackPort: brokerService.nodePort };
    const ids = new Set(pairs.flatMap(({ leader, standby }) => { return [leader, standby]; }));
    const brokers = Object.fromEntries([...ids].map((id) => { return [id, brokerEndpoint(document, id, options)]; }));
    const replicas = pairs.map((pair) => {
        const streams = streamPolicy(policy, pair.machine, true);
        const telemetry = streams.find(({ landing }) => { return landing; });
        const { exchange } = telemetry.restore;
        return { ...pair, epoch, streams, landings: [{ exchange, queue: telemetry.landing, keys: ['#'],
            bindings: landingBindings(result, pair.machine, exchange, policy) }] };
    });
    const blocked = brokers[node] && brokerEndpoint(document, policy.archive, options);
    return appendBrokerReplicas(result, { node, brokers, blocked, replicas });
}

function meshRestriction(rules, policy, node) {
    const home = rules.groups.find(({ history, preference }) => { return history && preference[0] === node; });
    const keys = home?.keys.filter((key) => { return policy.restrictPrefixes.some((prefix) => { return key.startsWith(prefix); }); });
    return keys && { queue: policy.restrictQueue, keys: Object.fromEntries(keys.map((key) => {
        return [`${key.split('.')[0]}.#`, key];
    })) };
}

/** Compile replica streams and peer mesh from the installation's topology and broker declarations. */
export default function brokerFleetPolicy(policy, { machines, classifierRules: rules, federation }) {
    const pairs = pairsFor(machines, policy.pairs);
    const meshIds = Object.freeze([...new Set([
        ...rules.groups.filter(({ history }) => { return history; }).flatMap(({ preference }) => { return preference; }),
        ...rules.mesh.originCopies,
        ...rules.groups.flatMap(({ preference }) => { return preference; })
    ])]);
    function replicaPlan({ machine, leader, standby, epoch, brokers, central, forwardOutbox = false }) {
        if (leader === standby) { throw new TypeError(deploymentTemplate(policy.sameTargetError, { machine })); }
        if (!brokers[leader] || !brokers[standby]) { throw new TypeError(deploymentTemplate(policy.missingBrokerError, { machine })); }
        return brokerReplicaPlan({ leader, standby, epoch, brokers, blocked: central,
            exchange: policy.exchange, streams: streamPolicy(policy, machine, forwardOutbox) });
    }
    function edgeReplicas(brokers, central, epoch, forwardOutbox = false) {
        return pairs.map((pair) => { return replicaPlan({ ...pair, epoch, brokers, central, forwardOutbox }); });
    }
    function meshEndpoint(document, node) {
        return brokerEndpoint(document, node, { ...policy.access, ...policy.meshAccess,
            fallbackPort: document.edgeControlPlane?.brokerService?.nodePort ?? policy.meshAccess.fallbackPort });
    }
    return {
        replicaPlan, edgeReplicas, meshEndpoint, meshIds,
        edgePairs() { return pairs.map((pair) => { return { ...pair }; }); },
        fleetFor(nodes, central, epoch) {
            const brokers = Object.fromEntries(nodes.map(({ id, brokerEndpoint: endpoint }) => { return [id, endpoint]; }));
            return edgeReplicas(brokers, central, epoch);
        },
        attachReplicas(document, node, result) { return attachReplicas(policy, pairs, document, node, result); },
        attachTelemetryMesh(document, node, result) {
            return attachBrokerMesh(document, node, result, { peers: meshIds, endpoint: meshEndpoint,
                restrict: meshRestriction(rules, policy, node), federation });
        }
    };
}
