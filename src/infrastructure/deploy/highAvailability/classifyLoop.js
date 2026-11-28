/**
 * Publishes the calculator choice and starts only the local writer that owns it.
 *
 * Missing state waits. The living active writer keeps the group until the
 * incoming node has armed, then the stored choice flips.
 *
 * {{{
 * openClassify(ctx)
 * }}}
 */
import deploymentPatch from '../deploymentPatch.js';
import reconcileDeployments from '../reconcileDeployments.js';
import reconcileStoredChoice from '../../../application/control/reconcileStoredChoice.js';
import serveReconciliation from '../../management/serveReconciliation.js';
import jsonAssignments from '../../../application/control/jsonAssignments.js';
import { decide, groupAck, permit, prepared, writers } from './classifyGate.js';
import { stamp, tagged } from './classifyWatermark.js';

const leaseNames = ['SUPERVISOR_LEASE_URL', 'SUPERVISOR_LEASE_URL_HELD'];

/** Describe the environment and replica change for one classifier workload. */
export function operation(body, step) {
    const name = step.lease === 'absent' ? leaseNames[1] : leaseNames[0];
    return deploymentPatch(body, {
        rename: step.lease ? { aliases: leaseNames, name } : undefined,
        environment: { CLASSIFY_GROUP: step.groups, SUPERVISOR_WRITER_ROLE: step.role },
        replicas: step.replicas
    });
}

/** True when the writer lease is unheld and the rollout has finished. */
export function released(body) {
    const env = body.spec?.template?.spec?.containers?.[0]?.env ?? [];
    const lease = env.find((row) => { return leaseNames.includes(row.name); });
    const want = body.spec?.replicas ?? 0;
    const status = body.status ?? {};
    return lease?.name === 'SUPERVISOR_LEASE_URL_HELD' && !env.some((row) => { return row.name === 'SUPERVISOR_LEASE_URL'; })
        && status.updatedReplicas === want;
}

/** True when the incoming node already posted a ready note newer than the stored choice. */
export function noted(ack, pending, ackRev, recordRev) {
    return ack?.pending === pending && Number(ackRev) > Number(recordRev);
}

async function ready(ctx, deployments, rows, group) {
    if (ctx.armed) { return ctx.armed(rows, group); }
    const found = await Promise.all(rows.map(async (row) => {
        const current = await deployments.get(row.name);
        return current !== null && prepared(current, group);
    }));
    return found.every(Boolean);
}

async function note(ctx, group, record, { deployments, rows, view }) {
    if (!record?.pending || record.pending !== ctx.env.CONTROL_NODE_ID) { return; }
    const quiet = await ready(ctx, deployments, rows, group);
    const key = `classify-ready~${ctx.env.CONTROL_NODE_ID}~${group}`;
    const ack = view.assignments[key];
    const ackRev = view.revisions[`assignments/${key}`];
    const recordRev = view.revisions['assignments/classify-record'];
    if (!quiet || noted(ack, record.pending, ackRev, recordRev)) { return; }
    await jsonAssignments(ctx.call, ctx.prefix).write(key, { pending: record.pending });
}

function choice(ctx, previous, view) {
    const now = Date.now();
    const timing = { replacementDelayMs: Number(ctx.env.CONTROL_CLASSIFY_DELAY_MS ?? 60000), clockSkewMs: Number(ctx.env.CONTROL_CLOCK_SKEW_MS ?? 5000) };
    return Object.fromEntries(ctx.rules.groups.map((group) => {
        const current = previous[group.id] ?? {};
        const ack = groupAck(view.assignments, group.id, current.pending, view.revisions);
        return [group.id, decide(current, group.preference, tagged(view.reports, view.assignments, group.id), now, {
            ...timing, ack, revision: view.revisions['assignments/classify-record'], stores: group.stores, near: group.near
        })];
    }));
}

async function enforce(ctx, record, view) {
    const planned = writers(ctx.env.CONTROL_NODE_ID, ctx.local, record);
    const deployments = reconcileDeployments({
        namespace: ctx.namespace,
        onPatch(step, patch) { process.stderr.write(`classify gate: ${step.name} ${patch.path}\n`); }
    });
    const apply = ctx.patch ?? ((step) => { return deployments.apply(step, operation); });
    await planned.reduce(async (prior, step) => { await prior; await apply(step); }, Promise.resolve());
    await Object.entries(ctx.local).reduce(async (done, [group, rows]) => {
        await done;
        await note(ctx, group, record[group], { deployments, rows, view });
    }, Promise.resolve());
}

/** Read reports, publish one stored choice, and apply only that record. */
export async function cycle(box, ctx) {
    await stamp(ctx);
    const key = 'classify-record';
    const assignments = jsonAssignments(ctx.call, ctx.prefix);
    const { record, view } = await reconcileStoredChoice({
        key,
        read() { return ctx.read(); },
        choose(previous, snapshot) { return choice(ctx, previous, snapshot); },
        compareAndSet(revision, next) { return assignments.compareAndSet(key, revision, next); }
    });
    box.record = record;
    box.ready = true;
    if (ctx.federate) { await ctx.federate(record); }
    if (ctx.namespace && ctx.env.CONTROL_CLASSIFY_APPLY === 'true') { await enforce(ctx, record, view); }
}

/** Serve permit text or the stored classify-record JSON. */
export function reply(req, res, nodeId, state) {
    const path = (req.url ?? '').split('?')[0];
    if (path === '/record') {
        if (!state.ready) {
            res.writeHead(503, { 'content-type': 'text/plain; charset=utf-8' });
            res.end('wait');
            return;
        }
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify(state.record));
        return;
    }
    const group = decodeURIComponent(path.split('/')[2] ?? '');
    res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(state.ready ? permit(nodeId, state.record[group]) : 'wait');
}

function failed(error) { process.stderr.write(`classify gate: ${error.name}\n`); }

/** Read reports, publish one choice per group, and apply this node's steps. */
export function openClassify(ctx) {
    const state = { record: {}, ready: false };
    const local = ctx.rules.local?.[ctx.env.CONTROL_NODE_ID] ?? {};
    return serveReconciliation({
        run() { return cycle(state, { ...ctx, local }); },
        respond(req, res) { reply(req, res, ctx.env.CONTROL_NODE_ID, state); },
        port: Number(ctx.env.CONTROL_CLASSIFY_PORT),
        onError: failed
    });
}
