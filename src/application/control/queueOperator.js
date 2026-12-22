import { candidate, existing, find, full, identity, matches, open, postcondition } from './queueActionPlan.js';

const modes = ['observe', 'approval', 'autonomous'];

function requiredActor(actor) {
    if (typeof actor !== 'string' || !actor.trim()) { throw new Error('An authenticated operator is required'); }
}

function resolution(snapshot, plan, now) {
    return postcondition(snapshot, plan, now) === 'applied' ? 'applied' : 'recovery-required';
}

function recovery({ store, now, byId, observe }, { save }) {
    return {
        async resolve(id, actor, fenced) {
            requiredActor(actor);
            const row = await store.read();
            const plan = find(row.state, id);
            if (row.state.mode !== 'observe' || fenced !== true || !plan
                || !['applying', 'dispatching', 'verifying', 'uncertain'].includes(plan.status)) {
                throw new Error('Pause queue control and confirm the previous writer is fenced before resolving');
            }
            const snapshot = await observe();
            if (!full(snapshot, now())) { throw new Error('Queue plan outcome cannot be verified'); }
            const achieved = Boolean(existing(snapshot, plan.binding)) === (plan.action === 'attach');
            const status = achieved ? resolution(snapshot, plan, now()) : 'failed';
            if (!await save(row, status, actor, { ...plan, resolvedBy: actor, writerFenced: true }, snapshot.witness)) { throw new Error('Queue plan changed'); }
            return { ...plan, status };
        },
        async rollback(id, actor) {
            requiredActor(actor);
            const row = await store.read();
            const plan = find(row.state, id);
            const snapshot = await observe();
            const original = byId.get(plan?.rule);
            const active = row.state.plans?.some((entry) => { return entry.original === id && open.includes(entry.status); });
            if (!plan || plan.action !== 'detach' || !['applied', 'recovery-required'].includes(plan.status) || !original || active
                || !full(snapshot, now()) || !matches(plan.binding, original.binding) || existing(snapshot, plan.binding)) {
                throw new Error('Queue rollback cannot be planned from the current state');
            }
            const rollback = candidate({ ...original, binding: identity(plan.binding) }, snapshot, now(), { action: 'attach', original: id });
            if (!await save(row, 'proposed', actor, rollback)) { throw new Error('Queue plan changed'); }
            return rollback;
        }
    };
}

export default function queueOperator(runtime, record) {
    const { store, now } = runtime;
    const defaultMode = runtime.defaultMode ?? 'observe';
    const { save, audit } = record;
    return {
        async status(id) {
            const { state } = await store.read();
            return id ? find(state, id) ?? null : { mode: state.mode ?? defaultMode, plans: state.plans ?? [] };
        },
        async mode(mode, actor) {
            requiredActor(actor);
            if (!modes.includes(mode)) { throw new Error('Invalid queue control mode'); }
            const row = await store.read();
            if ((row.state.mode ?? defaultMode) === mode) { return mode; }
            if (!await store.commit(row.revision, { ...row.state, mode, epoch: (row.state.epoch ?? 0) + 1 }, audit(`mode:${mode}`, actor))) {
                throw new Error('Queue control state changed');
            }
            return mode;
        },
        async approve(id, actor) {
            requiredActor(actor);
            const row = await store.read();
            const plan = find(row.state, id);
            if (!plan || plan.status !== 'proposed' || now() >= plan.expiresAt) { throw new Error('Queue plan is absent or stale'); }
            if (!['approval', 'autonomous'].includes(row.state.mode)) { throw new Error('Queue control mode does not permit approval'); }
            const approved = { ...plan, approvedBy: actor, approvalEpoch: row.state.epoch };
            if (!await save(row, 'approved', actor, approved)) { throw new Error('Queue plan changed'); }
            return { ...approved, status: 'approved' };
        },
        async cancel(id, actor) {
            requiredActor(actor);
            const row = await store.read();
            const plan = find(row.state, id);
            if (!plan || !['proposed', 'approved'].includes(plan.status)) { throw new Error('Queue plan cannot be canceled'); }
            if (!await save(row, 'canceled', actor, plan)) { throw new Error('Queue plan changed'); }
            return { ...plan, status: 'canceled' };
        },
        ...recovery(runtime, record)
    };
}
