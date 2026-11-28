import { deploymentStage } from './compileDeploymentHooks.js';
import { preserveKubeRestart } from './deploymentKube.js';
import preflightKubeStorage from './preflightKubeStorage.js';
import verifyPeerBrokerPerimeter from './verifyPeerBrokerPerimeter.js';

function preserveRestart(plan, declarations, kube) {
    for (const declaration of declarations) {
        const stage = plan.stages.find(({ id }) => { return id === declaration.stage; });
        if (stage && declaration.workload) {
            stage.values.podAnnotations = preserveKubeRestart(kube, declaration.workload, stage.values.podAnnotations);
        }
        for (const object of stage?.values.extraObjects ?? []) {
            if (declaration.objectKind && object.kind === declaration.objectKind) {
                const { metadata } = object.spec.template;
                metadata.annotations = preserveKubeRestart(kube, `${object.kind.toLowerCase()}/${object.metadata.name}`, metadata.annotations, stage.namespace);
            }
        }
    }
}

function secrets({ postgresSecret, brokerSecrets, runtimeSecret, requiredSecretKeys, databaseRuntime }, database) {
    return [
        ...(brokerSecrets ?? []).map((name) => { return { name }; }),
        { name: runtimeSecret, keys: requiredSecretKeys },
        { name: postgresSecret, keys: database.secretKeys },
        ...(databaseRuntime ? [{ name: databaseRuntime.runtimeSecret, keys: [databaseRuntime.runtimeKey] }] : [])
    ];
}

function storageTemplates(plan, database, postgres, broker, rabbitmq) {
    if (!plan.preserveStoragePodTemplates) { return []; }
    return [{ name: database.name, values: postgres }, ...(plan.brokerSecurity ? [] : [{ name: broker.name, values: rabbitmq }])];
}

function checkPerimeter(plan, evidence, selector, kube) {
    const policy = plan.prerequisites.peerBrokerPerimeter;
    if (!policy) { return; }
    const allowedPeers = policy.spec.ingress[0].from.filter((peer) => { return peer.ipBlock; }).map((peer) => {
        return peer.ipBlock.cidr.replace(/\/(?:32|128)$/u, '');
    });
    verifyPeerBrokerPerimeter({ context: plan.context, policy, allowedPeers, selector, proof: evidence.peerBrokerPerimeter }, kube);
}

function storageResources(plan, policy) {
    const declared = (policy.requiredResources ?? []).filter(({ stage }) => {
        return !stage || plan.stages.some(({ id }) => { return stage === id; });
    }).map(({ name, namespace }) => { return { name, namespace }; });
    return [...plan.prerequisites.preservedConfigMaps.map((name) => { return { name: `configmap/${name}` }; }), ...declared];
}

/** Bind rollout storage checks to the projected resources and supplied identity evidence. */
export default function stagedStoragePreflight(plan, policy, { evidence, execute, action }) {
    const stage = deploymentStage(plan, policy.stage);
    const { postgres, rabbitmq } = stage.values;
    const { database, broker } = policy;
    return preflightKubeStorage({
        context: plan.context,
        namespace: plan.namespace,
        nodeAddress: plan.nodeAddress,
        secrets: secrets(plan.prerequisites, database),
        beforeStorage: evidence && ((kube) => { checkPerimeter(plan, evidence, broker.selector, kube); }),
        layouts: [{ name: database.name, volume: database.volume, mountPath: database.mountPath, claim: postgres.existingClaim,
            env: database.environment, environmentValue: postgres.data }],
        preserveTemplates: storageTemplates(plan, database, postgres, broker, rabbitmq),
        preserveAnnotations(kube) { preserveRestart(plan, policy.preserveRestart ?? [], kube); },
        verifyTemplates: evidence && { stage, workloads: rabbitmq.definitionsSecret ? [database.name] : [database.name, broker.name] },
        claims: plan.prerequisites.existingClaims.map((name) => {
            return { name, claimUid: evidence?.claims[name], volumeName: evidence?.volumes[name].name, volumeUid: evidence?.volumes[name].uid };
        }),
        resources: storageResources(plan, policy)
    }, action, execute);
}
