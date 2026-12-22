import deploymentTemplate from '../../infrastructure/deploy/deploymentTemplate.js';
import { profileDefinitionFor } from './releaseNodes.js';
import { expandProfiles } from './expandProfiles.js';

function resources(cpu, memory, maxCpu, maxMemory) {
    return { requests: { cpu, memory }, limits: { cpu: maxCpu, memory: maxMemory } };
}

const controlDefaults = {
    authUsernameKey: 'username', authPasswordKey: 'password', replacementDelayMs: 30000, clockSkewMs: 5000,
    initialClusterState: 'new', autoCompactionRetention: '1h', storage: '4Gi', storageClass: 'local-path',
    queueMaxBytes: 16777216, queueMaxRecords: 8192,
    agentResources: resources('100m', '128Mi', '1', '640Mi'),
    memberResources: resources('100m', '96Mi', '500m', '256Mi'),
    controllerResources: resources('25m', '32Mi', '250m', '128Mi'),
    historyResources: resources('50m', '96Mi', '500m', '384Mi')
};

function nodeSettings(node, deployment) {
    const profile = node.agentProfile;
    const profiles = deployment.agentProfiles ?? {};
    if (profile !== undefined && !Object.hasOwn(profiles, profile)) {
        throw new TypeError(`Unknown control agent profile ${profile}`);
    }
    const clientTlsSecret = node.clientTlsSecret ?? (deployment.nodeTlsSecretTemplate
        && deploymentTemplate(deployment.nodeTlsSecretTemplate, { node: node.id }));
    return {
        ...node,
        capacity: node.capacity ?? 100,
        ...(profile !== undefined && { agent: { ...profiles[profile], ...node.agent } }),
        ...(clientTlsSecret && { clientTlsSecret })
    };
}

/** Supply runtime defaults for a named control-plane declaration. */
export default function normalizeControlPlane(raw) {
    if (raw?.readers === undefined) { return raw; }
    const { deployment = {}, nodes = [], ...control } = raw;
    const { images = {} } = deployment;
    return {
        version: 1, controlEpoch: 'initial', writerEpoch: 1, defaultCopies: 1,
        etcdImage: images.etcd,
        controllerImage: images.control,
        agentImage: images.control,
        supervisorImage: images.supervisor,
        receiverImage: images.historyReceiver,
        classifyApply: raw.classification !== undefined,
        historyEnabled: raw.history !== undefined,
        ...control,
        deployment,
        nodes: nodes.map((node) => { return nodeSettings(node, deployment); })
    };
}

function serverSettings(document, node) {
    const server = document.servers?.find(({ id }) => { return id === node.id; });
    const profile = server?.profile && profileDefinitionFor(document, server);
    const agent = profile?.apps?.scada?.collector?.controlAgent;
    return { ...node, ...(agent && { agent: { ...agent, ...node.agent } }) };
}

/** Bind a named topology to its installation's Kubernetes, credentials and release settings. */
export function bindControlInstallation(document, installation, images = {}) {
    const plane = document.controlPlane;
    const { etcd = {}, secrets = {}, ...release } = installation;
    const deployment = {
        nodeTlsSecretTemplate: secrets.nodeTls, catalogSecret: secrets.catalog, deliverySecret: secrets.delivery,
        ...plane.deployment, images: { ...plane.deployment?.images, ...images }
    };
    const input = { ...document, profiles: expandProfiles(document.profiles ?? {}) };
    return normalizeControlPlane({
        ...controlDefaults, ...release, ...etcd,
        controllerAuthSecret: secrets.controllerAuth, controllerTlsSecret: secrets.controllerTls,
        controllerEnabled: true, classifyApply: Object.values(plane.workloads ?? {}).some(({ assignments, processingProfile }) => {
            return processingProfile !== undefined || Object.keys(assignments ?? {}).length > 0;
        }),
        ...plane, deployment,
        nodes: (plane.nodes ?? []).map((node) => { return serverSettings(input, node); })
    });
}
