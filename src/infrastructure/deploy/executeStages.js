import { execFileSync } from 'node:child_process';
import executeRelease, { requireReleaseAction } from './executeRelease.js';

/** Execute ordered full release plans, preflighting every stage before mutations.
 * Stage rollout/afterReady and beforeApply gates must succeed before continuing.
 * Read-only actions execute each stage without invoking mutation gates.
 * Stages with buildDependencies enabled build their chart from its Helm lock.
 */
export default function executeStages(stages, action = 'render', execute = execFileSync) {
    if (!Array.isArray(stages) || !stages.length) { throw new Error('stages must be a nonempty array'); }
    requireReleaseAction(action);
    const charts = new Set(stages.filter(({ buildDependencies }) => { return buildDependencies === true; })
        .map(({ chart }) => { return chart; }));
    for (const chart of charts) {
        execute('helm', ['dependency', 'build', '--skip-refresh', chart], { stdio: 'pipe' });
    }
    if (['apply', 'adopt'].includes(action)) {
        for (const stage of stages) {
            // SSA can claim legacy fields only after the stage's CSA handoff.
            // Validate all stages without mutating their current ownership first.
            executeRelease(stage, action === 'adopt' ? 'check-adoption' : 'check', execute);
        }
    }
    return stages.map((stage) => { return executeRelease(stage, action, execute); });
}
