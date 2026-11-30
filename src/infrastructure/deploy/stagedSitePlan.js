import { deploymentContext, peerNodePort } from '../../application/deploy/deploymentPlan.js';
import { brokerClientEnvironment } from './brokerSecurity.js';
import buildDeploymentStages from './buildDeploymentStages.js';
import { databaseSecurity } from './databaseSecurity.js';
import deploymentTemplate from './deploymentTemplate.js';
import { secretEnvironment as environmentFromSecret } from './configuredSiteAssets.js';
import { brokerPolicy } from './securityPolicy.js';

function nodeAddress(server, service) {
    return new URL(server.api.find(({ id }) => { return id === service; }).url).hostname;
}

function peerResources({ document, target }, policy) {
    if (!document.edgeControlPlane?.enabled) { return []; }
    const { brokerService: service, nodes } = document.edgeControlPlane;
    const peerAddresses = nodes.map(({ id }) => {
        const server = document.servers.find((row) => { return row.id === id; });
        return nodeAddress(server, policy.target.address);
    });
    return peerNodePort({ ...policy.peerBroker, name: service.name, namespace: target.namespace, peerAddresses,
        port: service.port, nodePort: service.nodePort });
}

function secretBindings(assignments, secret) {
    const names = new Set();
    JSON.stringify(assignments, (key, value) => {
        if (key === '$secret') { names.add(value); }
        return value;
    });
    return Object.fromEntries([...names].map((name) => { return [name, { valueFrom: { secretKeyRef: { name: secret, key: name } } }]; }));
}

function buildSiteState(context, policy, ports) {
    const { app, broker, cluster, document, server, target, profile } = context;
    const assignments = ports.assignments(document, server, app);
    const secretEnvironment = secretBindings(assignments, app.api.secret);
    const controlCatalog = document.edgeControlPlane?.enabled ? ports.catalog(cluster, document) : null;
    const brokerEnvironment = broker && broker.phase !== 'prepare' && brokerClientEnvironment(broker);
    const peers = peerResources(context, policy);
    const authorizationJob = ports.authorizationJob(target.namespace, app, cluster);
    const address = nodeAddress(server, policy.target.address);
    return { ...context, assignments, controlCatalog, brokerEnvironment, nodeAddress: address,
        kiosk: ports.kioskPlan(cluster, address, profile.kiosk),
        collectorEnv: { ...deploymentTemplate(policy.collectorEnvironment, { assignments }), ...secretEnvironment, ...brokerEnvironment },
        peers, secretNames: Object.keys(secretEnvironment), authorizationJob };
}

function storage(state, ports) {
    const { app, authorizationJob, broker, cluster, document, expanded, peers, scada, server } = state;
    const definitions = ports.broker({ ...expanded, edgeControlPlane: document.edgeControlPlane }, server, app);
    const rabbitmq = ports.brokerValues({ ...scada.rabbitmq, extraConfig: { ...scada.rabbitmq.extraConfig, cluster_name: cluster }, definitions }, broker);
    return { values: { extraObjects: [authorizationJob, ...peers], postgres: { ...scada.postgres }, rabbitmq } };
}

function api(state, policy, ports) {
    const { app, brokerEnvironment, cluster, document, profile, security, server, target } = state;
    const image = server.profile.variables?.siteImage ?? profile.variables?.siteImage ?? app.collector.image;
    const environment = { ...ports.siteEnvironment(cluster, app, security), ...ports.classifyEnvironment(cluster, document), ...brokerEnvironment };
    const process = deploymentTemplate(policy.apiProcess, { app, image, environment });
    return { values: { processes: [process], extraObjects: ports.siteObjects(target.namespace, app) } };
}

function collector(state, policy, ports) {
    const { app, assignments, cluster, collectorEnv, controlCatalog, document } = state;
    const plane = document.edgeControlPlane;
    const resources = (plane?.historyEnabled === true && plane.agentResources) || app.collector.resources;
    const process = deploymentTemplate(policy.collectorProcess, { app, collectorEnv, collectorResources: resources });
    return { values: { processes: [ports.controlCollector(document, cluster, process)] },
        ...(controlCatalog && { controlCatalog, cutoverTasks: controlCatalog.tasks.filter((task) => {
            if (task.pinnedNode) { return false; }
            return document.controlPlane?.readers ? task.preference?.[0] === cluster
                : assignments.some(({ taskId }) => { return taskId === task.taskId; });
        }) }) };
}

function supervisorImage(document, fallback, cluster, policy) {
    const pin = document.servers?.find(({ id }) => { return id === cluster; })?.profile?.variables?.supervisorImage;
    if (pin) { return pin; }
    if (!document.edgeControlPlane?.enabled) { return fallback; }
    if (!document.edgeControlPlane.supervisorImage) { throw new TypeError(policy.supervisorImageError); }
    return document.edgeControlPlane.supervisorImage;
}

function supervisor(state, policy, ports) {
    const { app, brokerEnvironment, cluster, document, profile } = state;
    const image = supervisorImage(document, profile.apps.supervisor.image, cluster, policy);
    const machine = deploymentTemplate(policy.supervisor.machineId, { number: cluster.at(-1) });
    const config = ports.supervisorConfig(cluster, Boolean(brokerEnvironment), [machine], policy.supervisor.checkpointUrl);
    const environment = { ...(document.edgeControlPlane && { [policy.supervisor.groupVariable]: machine }),
        ...deploymentTemplate(policy.supervisorEnvironment ?? {}, { app }),
        ...environmentFromSecret(app.api.secret, policy.supervisorSecretKeys ?? {}), ...brokerEnvironment };
    return { values: { ...profile.apps.supervisor, ...deploymentTemplate(policy.supervisorValues, { app, image, config, environment }) } };
}

function stagesFor(state, policy, rollout, ports) {
    const { app, cluster, profile, target, kiosk } = state;
    const common = { context: cluster, namespace: target.namespace, release: cluster, ...rollout.release };
    const defaults = deploymentTemplate(policy.defaults, { app, edgeId: cluster.slice(policy.target.labelOffset) });
    return buildDeploymentStages(rollout.stages, { common, defaults, ports: {
        storage() { return storage(state, ports); },
        api() { return api(state, policy, ports); },
        collector() { return collector(state, policy, ports); },
        supervisor() { return supervisor(state, policy, ports); },
        frontend() { return { values: { ...profile.apps.frontend, ...deploymentTemplate(policy.frontendValues, { app }) } }; },
        kiosk() { return profile.kiosk.browserTargets.includes(cluster) ? { values: { extraObjects: ports.kioskObjects(kiosk) } } : null; }
    } });
}

function sitePlan(state, policy, stages) {
    const { app, broker, cluster, document, kiosk, nodeAddress: address, server, target, peers, security } = state;
    return { ...(broker && { brokerSecurity: broker }), deploymentEnabled: server.profile.variables?.deployEnabled !== false,
        kiosk, context: cluster, namespace: target.namespace, nodeAddress: address, preserveStoragePodTemplates: app.adoption.freezeStoragePodTemplates,
        prerequisites: {
            ...(document.edgeControlPlane?.enabled && { peerBrokerPerimeter: peers[1] }),
            ...(security?.database && { databaseRuntime: databaseSecurity(security) }),
            ...(broker && { brokerSecrets: [broker.definitionsSecret, broker.runtimeSecret] }),
            runtimeAuthJob: state.authorizationJob.metadata.name, runtimeSecret: app.api.secret, postgresSecret: state.scada.postgres.secret,
            ...policy.prerequisites, requiredSecretKeys: [...new Set([...state.secretNames, ...policy.prerequisites.requiredSecretKeys])].sort()
        }, stages };
}

/** Compile an isolated storage/API/reader release from chart templates, runtime policy and plant ports. */
export default function stagedSitePlan(policy, rollout, ports) {
    const targetPattern = new RegExp(policy.target.pattern, 'u');
    return function plan(cluster, input, security) {
        if (!targetPattern.test(cluster ?? '')) { throw new TypeError(policy.target.invalidTarget); }
        const broker = brokerPolicy(security);
        const document = input ?? ports.read();
        const context = deploymentContext(document, cluster);
        if (context.target.namespace !== policy.target.namespace || context.target.prefix !== policy.target.prefix) {
            throw new TypeError(policy.target.invalidScope);
        }
        const state = buildSiteState({ ...context, app: context.profile.apps.scada, cluster, document, security, broker }, policy, ports);
        return sitePlan(state, policy, stagesFor(state, policy, rollout, ports));
    };
}
