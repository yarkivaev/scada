import { execFileSync } from 'node:child_process';
import { waitForJob } from './deploymentChecks.js';
import { preserveKubeRestart } from './deploymentKube.js';
import deploymentTemplate, { deploymentCondition, deploymentReferences } from './deploymentTemplate.js';
import executeChartDeployment from './executeChartDeployment.js';
import { requireReleaseAction } from './executeRelease.js';

function writeValue(values, path, update) {
    const parts = path.split('.');
    const key = parts.pop();
    const target = parts.reduce((current, part) => {
        if (!current || !Object.hasOwn(current, part)) { throw new TypeError(`Unknown deployment value ${path}`); }
        return current[part];
    }, values);
    if (['__proto__', 'constructor', 'prototype'].includes(key)) { throw new TypeError(`Invalid deployment value ${path}`); }
    update(target, key);
}

function preserveRestarts(plan, declarations, kube) {
    for (const { when, workload, annotations } of declarations ?? []) {
        if (!when || deploymentCondition(when, plan)) {
            writeValue(plan, annotations, (row, key) => { row[key] = preserveKubeRestart(kube, workload, row[key]); });
        }
    }
}

function overrideValues(values, settings) {
    for (const [path, value] of Object.entries(settings.set ?? {})) {
        writeValue(values, path, (row, key) => { row[key] = deploymentTemplate(value, { values }); });
    }
    for (const path of settings.remove ?? []) {
        writeValue(values, path, (row, key) => { delete row[key]; });
    }
}

function release(plan, policy, settings, { bindings, afterReady }) {
    overrideValues(plan.values, settings);
    const current = { ...bindings, ...plan };
    return { fieldManager: policy.fieldManager, ...(settings.retirements && { retirements: settings.retirements }),
        prerequisites: deploymentReferences(policy.prerequisites, current),
        workloads: deploymentReferences(policy.workloads, current),
        afterReady: policy.afterReady && deploymentCondition(policy.afterReady.when, current) ? (ready, kube) => {
            const { job } = policy.afterReady;
            if (job && (!job.when || deploymentCondition(job.when, ready))) {
                waitForJob(kube, deploymentTemplate(job.target, ready), job.timeout);
            }
            afterReady?.(ready, kube);
        } : undefined };
}

/** Apply configured chart actions with scoped runtime ports and declarative release gates. */
export default function executeConfiguredChartDeployment(policy, action, { create, chartRoot, preflight, afterReady, execute = execFileSync }) {
    const overrides = policy.actionOverrides;
    const settings = overrides && Object.hasOwn(overrides, action) ? overrides[action] : {};
    const mode = settings.action ?? action;
    try { requireReleaseAction(mode); } catch (error) { throw new Error(policy.actionError ?? error.message); }
    const { plan, bindings } = create();
    return executeChartDeployment({ plan, action: mode, chartRoot,
        preflight(current, kube) {
            preserveRestarts(current, policy.preserveRestarts, kube);
            preflight?.(current, kube);
        },
        release(current) { return release(current, policy, settings, { bindings, afterReady }); }
    }, execute);
}
