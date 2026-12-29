import { createHash } from 'node:crypto';
import schedule from './schedule.js';

function match(catalog, report, previous, request, now) {
    const epoch = catalog.controlEpoch ?? 'initial';
    return previous?.assignments?.length > 0 && Number.isSafeInteger(previous.generation + 2)
        && previous.generation === request.generation && report?.appliedGeneration === previous.generation
        && request.bootId && report.bootId === request.bootId && !report.stopping && !report.fatal
        && Number.isSafeInteger(report.receivedAt) && Math.abs(now - report.receivedAt) <= 10000
        && request.controlEpoch === epoch && (previous.controlEpoch ?? 'initial') === epoch
        && (report.controlEpoch ?? 'initial') === epoch && previous.catalogVersion === catalog.version
        && request.catalogVersion === catalog.version && Number.isSafeInteger(request.start)
        && Number.isSafeInteger(request.until) && request.start <= now && now - request.start <= 15000
        && request.until - request.start <= 180000 && request.until - now >= 30000
        && !previous.holdUntil;
}

function hash(value) { return createHash('sha256').update(JSON.stringify(value)).digest('hex'); }

// Restrict retention to fixed owners so maintenance cannot add a duplicate.
function fixedOwner(catalog, request) {
    const task = catalog.tasks.find(row => { return row.taskId === request.keep; });
    if (!task) { return false; }
    const owners = task.pinnedNode ? [task.pinnedNode] : task.eligibleNodes;
    return owners?.includes(request.node) && owners.length <= (task.copies ?? 2);
}

// A different digest field ensures older controllers cannot turn a selective
// request into an empty assignment. No task may be added, edited or restarted.
function retained(catalog, report, previous, request) {
    const { keep, selectiveDigest, digest } = request;
    if (keep === undefined && selectiveDigest === undefined) { return hash(previous) === digest ? [] : null; }
    if (digest !== undefined || typeof keep !== 'string' || previous.assignments.length < 2 ||
        selectiveDigest !== hash(['retain-idle-v1', previous, keep, request.node, request.bootId, request.start, request.until])) { return null; }
    const kept = previous.assignments.filter(row => { return row.taskId === keep; });
    const live = report.tasks?.filter(row => { return row.taskId === keep; });
    if (!fixedOwner(catalog, request) || kept.length !== 1 || live?.length !== 1) { return null; }
    const [input] = kept;
    const [slot] = live;
    if (input.generation !== slot.generation || slot.state !== 'running' || slot.health !== 'unknown'
        || slot.lastRead !== null || slot.lastAccept !== null || slot.lastDelivery !== null || slot.reason !== null) { return null; }
    return kept;
}

// Only placement metadata survives a leadership change. Never persist a backup of
// assignments, checkpoint or delivery state. The mounted request cannot renew itself.
function target(catalog, reports, current, request, now) {
    const active = Object.entries(current).find(([, row]) => {
        return Number.isSafeInteger(row.holdUntil) && row.holdUntil > now;
    });
    if (active) { return active; }
    if (!request || !catalog.nodes.some(({ id }) => { return id === request.node; })) { return null; }
    const report = reports.find(({ nodeId }) => { return nodeId === request.node; });
    const previous = current[request.node];
    if (!match(catalog, report, previous, request, now)) { return null; }
    const assignments = retained(catalog, report, previous, request);
    if (!assignments) { return null; }
    return [request.node, { generation: previous.generation + 1, catalogVersion: catalog.version,
        controlEpoch: request.controlEpoch, assignments, holdUntil: request.until }];
}

/** Maintenance suspends all or all but one fixed, idle input. Retain normal placement on eligible peers. */
export default function placement(catalog, reports, current, options = {}) {
    const now = options.now ?? Date.now();
    const selected = target(catalog, reports, current, options.hold, now);
    if (!selected) { return schedule(catalog, reports, current, options); }
    const [id, snapshot] = selected;
    const nodes = catalog.nodes.map((node) => { return node.id === id ? { ...node, retired: true } : node; });
    const result = schedule({ ...catalog, nodes }, reports, { ...current, [id]: snapshot }, { ...options, now });
    return { ...result, [id]: snapshot };
}
