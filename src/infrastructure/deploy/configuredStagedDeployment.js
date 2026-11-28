import { execFileSync } from 'node:child_process';
import compileDeploymentHooks, { deploymentStage } from './compileDeploymentHooks.js';
import executeStagedDeployment from './executeStagedDeployment.js';
import stagedStoragePreflight from './stagedStoragePreflight.js';
import validateStagedDeploymentEvidence from './validateStagedDeploymentEvidence.js';

function registeredHooks(plan, policy, evidence, execute, ports) {
    return compileDeploymentHooks(policy.hooks, { plan, evidence, execute, ports: {
        reconcileBroker(ready, kube, { process, pruneShovels }) {
            const { rabbitmq } = deploymentStage(plan, policy.storage.stage).values;
            const input = { ...ready, brokerReconcileProcess: process, brokerPruneShovels: pruneShovels,
                values: { ...ready.values, rabbitmq } };
            ports.reconcile(input, kube, plan.brokerSecurity, execute);
        }
    } });
}

function operations(plan, policy, execute, operate) {
    return Object.fromEntries(Object.entries(policy.operations ?? {}).map(([command, action]) => {
        return [command, () => { return operate(plan.kiosk, action, execute); }];
    }));
}

/** Execute isolation and evidence guards around a declared staged deployment. */
export default function configuredStagedDeployment(policy, ports) {
    return function deploy(cluster, action = 'render', options = {}) {
        const { execute = execFileSync, evidence, document, security: input, now = Date.now(), backendOnly = false } = options;
        if (backendOnly && action.startsWith(policy.backendOnlyActionPrefix)) { throw new Error(policy.backendOnlyError); }
        const plan = ports.plan(cluster, document, input);
        return executeStagedDeployment({
            plan, action,
            disabledActions: plan.deploymentEnabled ? [] : policy.disabledActions,
            omitStages: backendOnly ? policy.backendOnlyOmit : [],
            actions: operations(plan, policy, execute, ports.operate),
            prepare(mode) {
                const security = ports.security(mode, cluster, execute, input);
                const prepared = ports.plan(cluster, document, security);
                return mode === 'render' ? ports.publicOutput(prepared) : prepared;
            },
            validateMutation(current) { validateStagedDeploymentEvidence(current, policy.evidence, evidence, now); },
            preflight(current, mode, mutate) {
                stagedStoragePreflight(current, policy.storage, { evidence: mutate ? evidence : null, execute, action: mode });
            },
            stageHooks(current) { return registeredHooks(current, policy, evidence, execute, ports); },
            afterApply: backendOnly ? undefined : (current) => { return ports.operate(current.kiosk, policy.afterApply, execute); }
        }, execute);
    };
}
