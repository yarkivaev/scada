import deploymentTemplate from '../../infrastructure/deploy/deploymentTemplate.js';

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
