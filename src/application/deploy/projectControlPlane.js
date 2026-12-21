import { collectorMemoryDeployment, etcdMembership } from './controlPlan.js';
import controlPlaneConfiguration from './controlPlaneConfiguration.js';
import { controlSecretKey } from './compileControlCatalog.js';
import projectCollectionRoutes from './projectCollectionRoutes.js';
import normalizeControlPlane from './normalizeControlPlane.js';

function hostDevices(servers, node) {
    const streams = servers.find(({ id }) => { return id === node; })?.fan_in ?? [];
    return [...new Set(streams.filter(({ from }) => { return from.startsWith('rtu://'); }).map(({ from }) => {
        return from.slice(6).split(':')[0];
    }))].sort();
}

function chartValues(config, server, servers, policy, ports) {
    const { endpoints, initialCluster } = etcdMembership(config.nodes, config);
    const brokerEndpoints = Object.fromEntries(config.nodes.map(({ id, brokerEndpoint }) => { return [id, brokerEndpoint]; }));
    return {
        ...config,
        memberResources: server.etcd?.resources ?? config.memberResources,
        historyBindings: ports.historyBindings(server.id),
        historyAmqpKey: controlSecretKey('AMQP_URL', server.id),
        historyMaintenance: config.historyEnabled !== false && ports.historyMaintenance(server.id),
        initialCluster, endpoints,
        member: server.voter ? { ...server, tlsSecret: server.serverTlsSecret ?? `${server.id}-control-server` } : null,
        agent: collectorMemoryDeployment(config, server, {
            brokerEndpoints: Object.fromEntries(Object.entries(brokerEndpoints).map(([id, url]) => {
                return [controlSecretKey('AMQP_URL', id), url];
            })),
            endpoints, hostDevices: hostDevices(servers, server.id), deliverySecret: policy.deliverySecret, extraEnv: ports.checkpoint(config, server)
        }),
        reconcile: ports.reconcile(config.classifyApply),
        brokerEndpoints: JSON.stringify(brokerEndpoints),
        rabbitmqManagement: policy.rabbitmqManagement
    };
}

/** Project one control release from a plant document and supplied policy and runtime bindings. */
export default function projectControlPlane(cluster, document, policy, ports) {
    const { servers } = projectCollectionRoutes(document);
    const config = controlPlaneConfiguration(normalizeControlPlane(document[policy.section]), servers, policy);
    const server = config.nodes.find(({ id }) => { return id === cluster; });
    if (!server) { throw new TypeError(`Unknown edge ${cluster}`); }
    const catalog = ports.catalog(document, config);
    const classification = ports.classification(document, config, catalog);
    return {
        context: cluster, namespace: config.namespace, release: config.release, chart: policy.chart,
        supervisor: ports.supervisor(config, server, classification.machines[server.id]), classification,
        replicas: ports.replicas(config, document), catalog,
        values: chartValues(config, server, servers, policy, ports)
    };
}
