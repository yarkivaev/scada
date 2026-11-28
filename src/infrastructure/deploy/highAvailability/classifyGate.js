/**
 * Chooses the one node allowed to calculate and the local deployment steps.
 *
 * Store beats a surviving spool, and a spool beats any Ready supervisor. A
 * missing report is a dead node. Failover changes the machine set on the
 * already running writer, never the replica count. Failback waits until the
 * restored home has live observations covering a real replicated segment.
 *
 * {{{
 * decide({}, ['preferred', 'standby'], [], 0, { replacementDelayMs: 30, clockSkewMs: 5 })
 * }}}
 */
import { restored } from './supervisorReplica.js';

/** True when a node report is recent enough to keep its calculator. */
export function alive(report, now, timing) {
    const at = report?.receivedAt;
    return Number.isFinite(at) && at <= now + timing.clockSkewMs && now - at <= timing.replacementDelayMs;
}

function capable(id, found, now, options) {
    const mark = found.get(id);
    if (!Number.isSafeInteger(mark?.observationMs) || !Number.isSafeInteger(mark?.segmentEndMs)) { return true; }
    return restored(mark, now, options);
}

function handoff(desired, active, silent, ready, released) {
    if (desired === active || silent) { return { active: silent ? desired : active, pending: null }; }
    if (!ready) { return { active, pending: null }; }
    return released ? { active: desired, pending: null } : { active, pending: desired };
}

function rankOf(id, stores, near) {
    if (stores.includes(id)) { return 2; }
    if (near.includes(id)) { return 1; }
    return 0;
}

/** Next classifier record for one group. */
export function decide(record, preference, reports, now, options) {
    const found = new Map(reports.map((row) => { return [row.nodeId, row]; }));
    const stores = options.stores ?? [preference[0]];
    const near = options.near ?? preference.slice(1, 2);
    const ready = preference.filter((id) => { return alive(found.get(id), now, options); });
    const ranked = [...ready].sort((left, right) => {
        return rankOf(right, stores, near) - rankOf(left, stores, near) || preference.indexOf(left) - preference.indexOf(right);
    });
    const inside = preference.includes(record.active);
    const desired = ranked.find((id) => { return capable(id, found, now, options); }) ?? ranked[0] ?? (inside ? record.active : undefined) ?? preference[0];
    const active = inside ? record.active : preference[0];
    const silent = !inside || !alive(found.get(record.active), now, options);
    const released = Boolean(record.pending && options.ack?.pending === record.pending
        && Number(options.ack.revision) > Number(options.revision));
    return handoff(desired, active, silent, capable(desired, found, now, options), released);
}

/** Run the active node, arm the incoming node, wait otherwise. */
export function permit(nodeId, record) {
    if (record?.active === nodeId) { return 'run'; }
    return record?.pending === nodeId ? 'arm' : 'wait';
}

/** Ordered local changes. The warm writer stays at one replica. */
export function steps(nodeId, local, record = {}) {
    const role = permit(nodeId, record);
    const lease = role === 'run' || role === 'arm' ? 'present' : 'absent';
    return local.map((row) => { return { name: row.name, replicas: 1, lease }; });
}

function merge(deploys, name, group, owned) {
    const current = deploys.get(name) ?? { name, replicas: 1, lease: 'absent', groups: '', role: 'standby' };
    if (owned) {
        current.lease = 'present';
        current.role = 'leader';
        current.groups = current.groups ? `${current.groups},${group}` : group;
    }
    deploys.set(name, current);
}

/** One step per Deployment: lease present if any owned group shares that writer. */
export function writers(nodeId, local, record = {}) {
    const deploys = new Map();
    Object.entries(local).forEach(([group, rows]) => {
        const role = permit(nodeId, record[group]);
        const owned = role === 'run' || role === 'arm';
        rows.forEach((row) => { merge(deploys, row.name, group, owned); });
    });
    return [...deploys.values()];
}

/** Hide classifier keys from the collector scheduler. */
export function visible(view) {
    const assignments = Object.fromEntries(Object.entries(view.assignments ?? {}).filter(([id]) => { return !id.startsWith('classify-'); }));
    const revisions = Object.fromEntries(Object.entries(view.revisions ?? {}).filter(([key]) => { return !key.startsWith('assignments/classify-'); }));
    return { ...view, assignments, revisions };
}

/** True when the writer lease is held, the group is in env, and the rollout has finished. */
export function prepared(body, group) {
    const env = body.spec?.template?.spec?.containers?.[0]?.env ?? [];
    const lease = env.find((row) => { return row.name === 'SUPERVISOR_LEASE_URL' || row.name === 'SUPERVISOR_LEASE_URL_HELD'; });
    const groups = env.find((row) => { return row.name === 'CLASSIFY_GROUP'; })?.value ?? '';
    const want = body.spec?.replicas ?? 0;
    return lease?.name === 'SUPERVISOR_LEASE_URL' && !env.some((row) => { return row.name === 'SUPERVISOR_LEASE_URL_HELD'; })
        && groups.split(',').includes(group) && body.status?.updatedReplicas === want;
}

/** Ready note from the node that is arming the group. */
export function groupAck(assignments, group, pending, revisions = {}) {
    if (!pending) { return null; }
    const id = `classify-ready~${pending}~${group}`;
    const value = assignments[id];
    return value ? { pending: value.pending, revision: revisions[`assignments/${id}`] } : null;
}
