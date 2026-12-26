import { reconcile as converge } from '@yarkivaev/fleet';

export function fresh(at, now, ttl) { return Number.isFinite(at) && at <= now + 5000 && now - at < ttl; }

export function status({ desired, mod, reports, assignments, collectors }, now = Date.now()) {
    if (!desired) { return []; }
    const { revision, catalog } = desired;
    return Object.keys(desired.nodes).map(node => {
        const row = reports[node] ?? {};
        const assignment = assignments[node] ?? {};
        const collector = collectors[node] ?? {};
        let phase = row.revision === revision && row.targetMod === mod ? row.phase : 'Pending';
        if (!fresh(row.at, now, 60000)) { phase = 'Offline'; }
        if (phase === 'Ready') {
            if (desired.lifecycle?.[node] && row.lifecycle !== 1) { phase = 'UpgradeRequired'; }
            else if (row.applied !== revision || assignment.catalogVersion !== catalog.version ||
                !Number.isSafeInteger(assignment.generation) || (assignment.controlEpoch ?? 'initial') !== (catalog.controlEpoch ?? 'initial') ||
                (collector.controlEpoch ?? 'initial') !== (catalog.controlEpoch ?? 'initial')) { phase = 'Pending'; }
            else if (!fresh(collector.receivedAt, now, 15000)) { phase = 'Stale'; }
            else if (collector.receivedGeneration !== assignment.generation) { phase = 'Pending'; }
            else if (collector.tasks?.some(task => { return task.state === 'failed'})) { phase = 'Error'; }
            else if (collector.appliedGeneration !== assignment.generation) { phase = 'Pending'; }
        }
        return { node, phase, desired: revision, applied: row.applied ?? null, lastSeen: row.at ?? null,
            detail: row.revision === revision && row.targetMod === mod ? row.detail : undefined,
            generation: assignment.generation, appliedGeneration: collector.appliedGeneration };
    });
}

export function healthy(others, cluster, required) {
    const members = others.filter(row => { return row?.header?.cluster_id === cluster && row.header.member_id &&
        !row.errors?.length && !row.isLearner && row.leader && row.leader !== '0'});
    return members.some(({ leader }) => { return new Set(members.filter(row => { return row.leader === leader})
        .map(row => { return row.header.member_id})).size >= required});
}

function collectorPhase(view, node) {
    const { revision } = view.desired;
    const reports = { [node]: { at: Date.now(), lifecycle: 1, phase: 'Ready', applied: revision, revision, targetMod: view.mod } };
    return status({ ...view, reports }).find(row => { return row.node === node; }).phase;
}

// Translate Fleet decisions into the compressed Control v1 protocol during rolling upgrades.
function observation(view, node, action, phase) {
    if (phase === 'Waiting') {
        return { phase: view.owner === node ? 'Updating' : 'Pending', detail: action.key };
    }
    if (phase === 'Pending') { return { phase, detail: `Waiting for ${view.owner}` }; }
    if (phase === 'Blocked') { return { phase, detail: 'Control quorum' }; }
    if (phase === 'InsufficientPermissions') { return { phase, detail: action.denied }; }
    return { phase, detail: action?.key };
}

function port(db, view, node, state) {
    const { desired, mod } = view;
    return {
        read() { return { ...view, generation: mod }; },
        async commit(snapshot, id, row, operation) {
            const result = state.gate ?? observation(view, node, state.action, row.phase);
            if (operation === 'claim' && !await db.claim(view, node)) { return false; }
            const release = operation === 'release' || Boolean(state.gate && view.owner === node);
            return db.report(view, id, { ...result, revision: desired.revision, targetMod: mod,
                at: row.at, applied: row.applied, ...(desired.lifecycle?.[id] && { lifecycle: 1 }) }, release);
        }
    };
}

export async function reconcile(node, db, local) {
    const view = await db.read(node);
    const state = {};
    const agent = {
        async inspect() {
            const action = await local.inspect(view.desired, node);
            state.action = action;
            return action ?? null;
        },
        safe(action) {
            if (action.wave === 'application') {
                const phase = collectorPhase(view, node);
                if (phase !== 'Ready') {
                    state.gate = { phase, detail: 'Waiting for collector' };
                    return false;
                }
            }
            return local.safe(node);
        },
        apply(action) { return local.apply(action); }
    };
    await converge(node, port(db, view, node, state), agent);
}
