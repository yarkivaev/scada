import { createHash } from 'node:crypto';
import compileCollectorTasks from '../deploy/compileCollectorTasks.js';
import readDeploymentDocument from '../deploy/readDeploymentDocument.js';

function jobs(document, options) {
    if (!options.tasks.length) { throw new TypeError('Named collector DSL requires explicit --task selection'); }
    if (options.cluster || options.stream || options.adapter) { throw new TypeError('Named tasks cannot combine device selectors'); }
    const available = new Set(document.collectorTasks.map((task) => { return task.taskId; }));
    options.tasks.forEach((id) => { if (!available.has(id) && !options.previousIds.has(id)) { throw new TypeError(`Unknown collector task ${id}`); } });
    const collectorTasks = document.collectorTasks.filter((task) => { return options.tasks.includes(task.taskId); });
    return compileCollectorTasks({ collectorTasks }, {}, options.generation).map((task) => {
        if (task.spec.delivery !== 'durable' || task.spec.compatibilityKey) { return task; }
        const compatibilityKey = createHash('sha256').update(JSON.stringify({ adapter: task.spec.adapter, source: task.spec.source, transform: task.spec.transform, stateVersion: task.spec.stateVersion })).digest('hex');
        return { ...task, spec: { ...task.spec, compatibilityKey } };
    });
}
function execution(document, options) {
    const selected = (document.collectorTasks ?? []).filter((task) => { return options.tasks.includes(task.taskId); });
    const finite = selected.filter((task) => { return task.execution?.mode === 'once'; });
    if (!finite.length) { return undefined; }
    if (selected.length !== 1) { throw new TypeError('Run one-shot tasks separately from other assignments'); }
    const { startTimeoutMs } = finite[0].execution;
    if (!Number.isSafeInteger(startTimeoutMs) || startTimeoutMs < 1) { throw new TypeError('One-shot task requires a bounded startTimeoutMs'); }
    return { mode: 'once', startTimeoutMs };
}
function retirements(assignments, status, generation) {
    const desired = new Set(assignments.map((task) => { return task.taskId; }));
    const retired = status.tasks.filter((task) => { return task.state !== 'stopped' && !desired.has(task.taskId); });
    if (retired.some((task) => { return generation <= task.generation; })) { throw new TypeError('Increment DSL generation before retiring assignments'); }
    return retired.map((task) => { return { taskId: task.taskId, generation }; });
}
/** Read declarations on every reconcile and project assignments through the configured deployment ports. */
export default function collectorDslManifest({ read = readDeploymentDocument, devices, amend = (tasks) => { return tasks; } } = {}) {
    return (options, status = { tasks: [] }) => {
        const document = read(options.file);
        const generation = options.generation ?? document.generation ?? 1;
        if (!Number.isSafeInteger(generation) || generation < 0) { throw new TypeError('Invalid generation'); }
        const selection = { ...options, generation, previousIds: new Set(status.tasks.map((task) => { return task.taskId; })) };
        if (!document.collectorTasks && options.tasks.length) { throw new TypeError('--task requires named collector declarations'); }
        const assignments = amend(document.collectorTasks ? jobs(document, selection) : devices(document, selection), document);
        if (!assignments.length && !status.tasks.length) { throw new TypeError('DSL selection has no collector assignments'); }
        return { assignments, removals: retirements(assignments, status, generation), execution: execution(document, selection) };
    };
}
