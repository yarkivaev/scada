import { deploymentStage } from './compileDeploymentHooks.js';
import { validateDeploymentEvidence } from './deploymentChecks.js';

/** Validate rollout proof against the readers assigned by the prepared plan. */
export default function validateStagedDeploymentEvidence(plan, policy, evidence, now) {
    const collector = deploymentStage(plan, policy.collectorStage);
    const { controlCatalog } = collector;
    const tasks = controlCatalog ? controlCatalog.tasks.filter(({ pinnedNode }) => {
        return pinnedNode === plan.context;
    }) : JSON.parse(collector.values.processes[0].env.COLLECTOR_MANIFEST).assignments;
    const readers = Object.fromEntries(Object.entries(policy.optionalReaders ?? {}).map(([key, adapter]) => {
        return [key, tasks.some((task) => { return task.spec.adapter === adapter; })];
    }));
    return validateDeploymentEvidence({ context: plan.context, required: policy.required,
        claims: plan.prerequisites.existingClaims, catalogVersion: controlCatalog?.version, readers }, evidence, now);
}
