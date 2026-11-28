import { execFileSync } from 'node:child_process';
import bootstrapKubeStorage from './bootstrapKubeStorage.js';
import { deploymentStage } from './compileDeploymentHooks.js';
import { waitForJob } from './deploymentChecks.js';
import prepareKubePrerequisites from './prepareKubePrerequisites.js';

function prerequisiteObjects(plan, policy, objects, podCidrs) {
    const storage = deploymentStage(plan, policy.storageStage).values;
    const namespaces = policy.namespaces.map((name) => { return { apiVersion: 'v1', kind: 'Namespace', metadata: { name } }; });
    const claims = Object.entries(policy.claims).map(([name, role]) => {
        const { storageClass, storage: size } = storage[role];
        return { apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name, namespace: plan.namespace },
            spec: { accessModes: ['ReadWriteOnce'], storageClassName: storageClass, resources: { requests: { storage: size } } } };
    });
    return [...namespaces, ...objects(podCidrs), ...claims];
}

function preparePlan(plan, policy, objects, action, { execute, secrets }) {
    return prepareKubePrerequisites({
        context: plan.context, enabled: plan.deploymentEnabled, nodeAddress: plan.nodeAddress,
        requirePodCidrs: policy.requirePodCidrs, namespaces: policy.namespaces, credentials: policy.credentials,
        objects(podCidrs) { return prerequisiteObjects(plan, policy, objects, podCidrs); }
    }, action, { execute, secrets });
}

function bootstrap(plan, policy, objects, action, execute) {
    if (!plan.deploymentEnabled) { throw new Error(`${plan.context} deployment disabled: target is offline`); }
    const { missing } = preparePlan(plan, policy, objects, 'check', { execute });
    if (missing.length) { throw new Error(`Prepare prerequisites first: ${missing.join(', ')}`); }
    const stage = { ...deploymentStage(plan, policy.storageStage) };
    if (policy.job) { stage.afterReady = (_ready, kube) => { waitForJob(kube, plan.prerequisites[policy.job]); }; }
    return bootstrapKubeStorage({ context: plan.context, namespace: plan.namespace, storage: policy.workloads, stage }, action, execute);
}

/** Prepare prerequisites and stage durable storage without starting application readers. */
export default function deploymentRecovery({ policy, planFor, objects }) {
    return {
        prerequisites(target, document, podCidrs = []) {
            return prerequisiteObjects(planFor(target, document), policy, objects, podCidrs);
        },
        prepare(target, action = 'check', { execute, secrets, document } = {}) {
            return preparePlan(planFor(target, document), policy, objects, action, { execute, secrets });
        },
        bootstrap(target, action = 'check', { execute = execFileSync, document } = {}) {
            if (!['check', 'apply'].includes(action)) { throw new TypeError('Storage bootstrap action must be check or apply'); }
            return bootstrap(planFor(target, document), policy, objects, action, execute);
        }
    };
}
