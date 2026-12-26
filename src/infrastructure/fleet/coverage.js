import { fresh, status } from './state.js';

function taskEvidence(report, target, fact) {
    const task = report.tasks?.find(row => { return row.taskId === target.taskId; });
    if (!task || !Number.isSafeInteger(target.generation) || task.generation !== target.generation) { return { ...fact, state: 'unknown' }; }
    const running = !report.fatal && !report.stopping && task.state === 'running' && !['failed', 'degraded'].includes(task.health);
    return { ...fact, state: running ? 'running' : 'stopped', lastRead: task.lastRead ?? null, lastDelivery: task.lastDelivery ?? null };
}

function evidence(view, node, taskId, now) {
    const assignment = view.assignments[node];
    const report = view.collectors[node];
    const { catalog } = view.desired;
    const fact = { node, reportedAt: report?.receivedAt ?? null };
    if (!Array.isArray(assignment?.assignments) || assignment.catalogVersion !== catalog.version || !Number.isSafeInteger(assignment?.generation) ||
        (assignment.controlEpoch ?? 'initial') !== (catalog.controlEpoch ?? 'initial')) { return { ...fact, state: 'unknown' }; }
    const target = assignment.assignments.find(row => { return row.taskId === taskId; });
    if (!target) { return { ...fact, state: 'unassigned' }; }
    if (!fresh(report?.receivedAt, now, 15000) || report.receivedGeneration !== assignment.generation ||
        report.appliedGeneration !== assignment.generation || (report.controlEpoch ?? 'initial') !== (catalog.controlEpoch ?? 'initial')) {
        return { ...fact, state: 'unknown' };
    }
    return taskEvidence(report, target, fact);
}

function result(source, facts, count) {
    if (count > source.copies) { return 'excess'; }
    if (count === source.copies) { return 'running'; }
    if (source.eligible.length === source.maintenance.length) { return 'maintenance'; }
    if (facts.some(row => { return row.state === 'unknown' && !source.maintenance.includes(row.node); })) { return 'unknown'; }
    return count ? 'reduced' : 'stopped';
}

function diagnose(source, view, now, fallback) {
    const state = fallback ?? (source.taskId ? null : 'external');
    const facts = state ? [] : [...new Set(source.eligible)].map(node => { return evidence(view, node, source.taskId, now); });
    const running = state ? null : facts.filter(row => { return row.state === 'running'; }).length;
    const code = state ?? result(source, facts, running);
    return { ...source, running, code, facts, centralReceipt: null };
}

export function streamCoverage(plan, view, filter, now = Date.now()) {
    const sources = plan.streams.filter(row => { return !filter || row.stream === filter; });
    if (!sources.length) { throw new Error('Unknown collection stream'); }
    const revision = view?.desired?.revision ?? null;
    let fallback = null;
    if (!revision) { fallback = 'unknown'; }
    else if (revision !== plan.revision) { fallback = 'different'; }
    const streams = sources.map(row => { return diagnose(row, view, now, fallback); });
    return { at: now, revision, localRevision: plan.revision, nodes: view ? status(view, now) : [], streams };
}

// Observe real task identities before the application omits externally managed
// readers. The observation must never enter the hashed deployment document.
export function fleetStreamPlan(compile, sources) {
    const bindings = new Map();
    const desired = compile(({ id, streams }, taskId) => {
        if (bindings.has(id)) { throw new Error(`Ambiguous task for ${id}`); }
        bindings.set(id, { taskId, streams: new Set(streams.map(row => { return row.id; })) });
    });
    const scheduled = new Map(desired.catalog.tasks.map(task => { return [task.taskId, task]; }));
    const streams = sources.map(({ stream, group, eligible, maintenance, centralInDelivery }) => {
        const binding = bindings.get(group);
        if (!binding?.streams.has(stream)) { throw new Error(`Unresolved reader ${group}/${stream}`); }
        const task = scheduled.get(binding.taskId);
        return { stream, group, eligible, maintenance, centralInDelivery, taskId: task?.taskId ?? null, copies: task?.copies ?? null };
    });
    return { revision: desired.revision, streams };
}
