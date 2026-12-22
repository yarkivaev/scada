import { execFileSync } from 'node:child_process';
import path from 'node:path';
import applyHelmResources from './applyHelmResources.js';
import { waitForJob } from './deploymentChecks.js';
import { deploymentKube } from './deploymentKube.js';
import { deploymentCondition, deploymentReferences } from './deploymentTemplate.js';
import executeRelease from './executeRelease.js';

const releaseActions = ['render', 'check', 'diff', 'apply'];

function applyPlatform(plan, policy, ports, kube, execute) {
    applyHelmResources({ ...plan, fieldManager: policy.fieldManager, values: { ...plan.values, ...policy.values } }, {
        kinds: policy.kinds, decode: ports.decode, encode: ports.encode
    }, execute);
    return `${JSON.stringify(ports.bootstrap(plan, kube))}\n`;
}

function applyRelease(plan, policy, action, ports, { kube, execute }) {
    const release = { ...plan, prerequisites: deploymentReferences(policy.release.prerequisites, plan),
        workloads: deploymentReferences(policy.release.workloads, plan),
        beforeApply() { ports.beforeApply?.(plan, kube); },
        afterReady() {
            const { job } = policy.release;
            if (job && (!job.when || deploymentCondition(job.when, plan))) {
                waitForJob(kube, job.target, job.timeout);
            }
        } };
    const output = executeRelease(release, action, execute);
    return action === 'apply' && policy.afterApply ? ports.operate(policy.afterApply, plan, kube) : output;
}

/** Execute application releases, platform bootstrap, and explicitly registered operations. */
export default function executeManagedDeployment(planFor, policy, action, { chartRoot, execute = execFileSync, device, ...ports }) {
    const operations = policy.operations ?? {};
    const platform = policy.platform && action === policy.platform.action;
    if (!releaseActions.includes(action) && !platform && !Object.hasOwn(operations, action)) {
        throw new Error(policy.actionError ?? 'Unknown deployment action');
    }
    const selected = planFor();
    const plan = { ...selected, chart: path.resolve(chartRoot, selected.chart) };
    const target = deploymentKube(plan, execute, { stdio: ['pipe', 'pipe', 'inherit'] });
    function kube(args, input) { return String(target(args, input)); }
    if (platform) { return applyPlatform(plan, policy.platform, ports, kube, execute); }
    if (Object.hasOwn(operations, action)) { return ports.operate(operations[action], plan, kube, device); }
    return applyRelease(plan, policy, action, ports, { kube, execute });
}
