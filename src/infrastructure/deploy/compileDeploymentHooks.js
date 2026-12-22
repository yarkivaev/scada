import { requireWorkloadEnvironment, verifyPostgresReadiness, waitForJob } from './deploymentChecks.js';
import verifyCollectorCoverage from './verifyCollectorCoverage.js';

const timings = new Set(['beforeApply', 'afterReady']);

export function deploymentStage(plan, id) {
    const stage = plan.stages.find((candidate) => { return candidate.id === id; });
    if (!stage) { throw new TypeError(`Unknown deployment stage ${id}`); }
    return stage;
}

function builtInChecks({ plan, evidence, execute }) {
    return {
        collectorCoverage(_stage, _kube, { stage: id, workloads, namespace = plan.namespace, freshnessMs, clockSkewMs, container, statusUrl }) {
            const { controlCatalog, cutoverTasks } = deploymentStage(plan, id);
            if (controlCatalog) {
                verifyCollectorCoverage({ cluster: plan.context, namespace, evidence, execute,
                    tasks: cutoverTasks, workloads, freshnessMs, clockSkewMs, container, statusUrl });
            }
        },
        environment(_stage, kube, declaration) { requireWorkloadEnvironment(kube, declaration); },
        job(_stage, kube, { prerequisite, name, timeout }) {
            waitForJob(kube, prerequisite ? plan.prerequisites?.[prerequisite] : name, timeout);
        },
        postgresReadiness(_stage, kube, declaration) { verifyPostgresReadiness(kube, declaration); }
    };
}

function compileTiming(timing, steps, checks) {
    if (!timings.has(timing) || !Array.isArray(steps)) { throw new TypeError(`Invalid deployment hook ${timing}`); }
    const handlers = steps.map((step) => {
        if (!Object.hasOwn(checks, step?.check) || typeof checks[step.check] !== 'function') {
            throw new TypeError(`Unknown deployment check ${step?.check}`);
        }
        return (stage, kube) => { checks[step.check](stage, kube, step); };
    });
    return (stage, kube) => { handlers.forEach((handler) => { handler(stage, kube); }); };
}

/** Compile ordered stage checks using built-in operations and explicitly registered application ports. */
export default function compileDeploymentHooks(declarations, { plan, evidence, execute, ports = {} }) {
    const checks = { ...ports, ...builtInChecks({ plan, evidence, execute }) };
    return Object.fromEntries(Object.entries(declarations ?? {}).map(([stage, hooks]) => {
        return [stage, Object.fromEntries(Object.entries(hooks).map(([timing, steps]) => {
            return [timing, compileTiming(timing, steps, checks)];
        }))];
    }));
}
