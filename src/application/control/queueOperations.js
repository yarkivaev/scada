import queueOperator from './queueOperator.js';
import { candidate, existing, full, matches, open, postcondition, protectedBy, unused, validRule } from './queueActionPlan.js';

function updated(state, plan) {
    const plans = (state.plans ?? []).filter(({ id }) => { return id !== plan.id; });
    return { ...state, plans: [...plans.filter(({ status }) => { return open.includes(status); }),
        ...plans.filter(({ status }) => { return !open.includes(status); }).slice(-31), plan] };
}

function changes(snapshot, plan, rule, now) {
    const binding = existing(snapshot, plan.binding);
    return snapshot.revision !== plan.revision || now >= plan.expiresAt || !rule
        || !matches(plan.binding, rule.binding) || !matches(plan.replacement, rule.replacement)
        || (plan.action === 'detach' && (!binding || binding.propertiesKey !== plan.binding.propertiesKey))
        || (plan.action === 'attach' && binding);
}

async function dispatch(runtime, record, row, plan) {
    const [claimed, snapshot] = await Promise.all([runtime.store.read(), runtime.observe()]);
    const current = claimed.state.plans?.find(({ id }) => { return id === plan.id; });
    if (current?.status !== 'applying' || current.attemptedAt !== plan.attemptedAt) { return null; }
    const paused = claimed.state.epoch !== row.state.epoch || claimed.state.mode === 'observe';
    const now = runtime.now();
    if (paused || !full(snapshot, now) || changes(snapshot, plan, runtime.byId.get(plan.rule), now)
        || (plan.action === 'detach' && (!protectedBy(snapshot, plan) || !unused(snapshot, plan.binding)))) {
        await record.save(claimed, 'stale', plan.appliedBy, plan);
        return null;
    }
    const dispatched = { ...plan, dispatchedAt: now };
    return await record.save(claimed, 'dispatching', plan.appliedBy, dispatched, snapshot.witness) ? dispatched : null;
}

async function send(runtime, record, row, plan) {
    const dispatched = await dispatch(runtime, record, row, plan);
    if (!dispatched) { return; }
    let status = 'uncertain';
    try {
        if (plan.action === 'attach') { await runtime.attach(plan.binding); } else { await runtime.detach(plan.binding); }
        status = postcondition(await runtime.observe(), dispatched, runtime.now());
    } catch {
        status = 'uncertain';
    }
    const latest = await runtime.store.read();
    const current = latest.state.plans?.find(({ id }) => { return id === plan.id; });
    if (current?.status === 'dispatching' && current.dispatchedAt === dispatched.dispatchedAt) {
        await record.save(latest, status, plan.appliedBy, dispatched);
    }
}

async function apply(runtime, record, row, plan, actor) {
    const snapshot = await runtime.observe();
    const now = runtime.now();
    if (!full(snapshot, now)) { return; }
    if (changes(snapshot, plan, runtime.byId.get(plan.rule), now)) {
        await record.save(row, 'stale', actor, plan);
        return;
    }
    if (plan.action === 'detach' && (!protectedBy(snapshot, plan) || !unused(snapshot, plan.binding))) { return; }
    const attempting = { ...plan, attemptedAt: now, appliedBy: actor };
    if (await record.save(row, 'applying', actor, attempting, snapshot.witness)) {
        await send(runtime, record, row, attempting);
    }
}

function nextProposal(runtime, row, snapshot, enabled) {
    const { rules, now } = runtime;
    return rules.map((rule) => {
        const prior = row.state.plans?.find((plan) => { return plan.rule === rule.id && plan.status === 'proposed'; });
        if (prior && (prior.revision !== snapshot.revision || now() >= prior.expiresAt)) { return { plan: prior, status: 'stale' }; }
        const binding = existing(snapshot, rule.binding);
        if (!binding?.propertiesKey || !unused(snapshot, rule.binding) || !protectedBy(snapshot, rule)) { return null; }
        if (!prior) { return { plan: candidate({ ...rule, binding }, snapshot, now()), status: 'proposed' }; }
        if (enabled && row.state.mode === 'autonomous' && !prior.original && rule.autonomous === true) {
            return { plan: prior, actor: `autonomous:${rule.id}` };
        }
        return null;
    }).find(Boolean);
}

async function applyApproved(runtime, record, row, approved) {
    const expired = approved.approvalEpoch !== row.state.epoch || runtime.now() >= approved.expiresAt;
    if (expired) { await record.save(row, 'stale', approved.approvedBy, approved); }
    else { await apply(runtime, record, row, approved, approved.approvedBy); }
    return [];
}

async function advance(runtime, record, row, snapshot) {
    const plans = row.state.plans ?? [];
    const enabled = runtime.allowWrites && ['approval', 'autonomous'].includes(row.state.mode);
    const approved = plans.find(({ status }) => { return status === 'approved'; });
    if (approved && enabled) { return applyApproved(runtime, record, row, approved); }
    const proposal = nextProposal(runtime, row, snapshot, enabled);
    if (!proposal) { return plans.filter(({ status }) => { return status === 'proposed'; }); }
    if (proposal.actor) { await apply(runtime, record, row, proposal.plan, proposal.actor); return []; }
    const saved = await record.save(row, proposal.status, 'controller', proposal.plan);
    return proposal.status === 'proposed' && saved ? [proposal.plan] : [];
}

async function tick(runtime, record) {
    const snapshot = await runtime.observe({ record: true });
    const row = await runtime.store.read();
    const plans = row.state.plans ?? [];
    if (plans.some(({ status }) => { return ['applying', 'dispatching', 'uncertain'].includes(status); })) { return []; }
    const verifying = plans.find(({ status }) => { return status === 'verifying'; });
    if (verifying) {
        const status = postcondition(snapshot, verifying, runtime.now());
        if (status !== 'verifying') { await record.save(row, status, verifying.appliedBy, verifying); }
        return [];
    }
    if (!full(snapshot, runtime.now())) { return []; }
    return advance(runtime, record, row, snapshot);
}

function records(store, node, now) {
    function audit(event, actor, plan) { return { event, actor, at: now(), node, ...(plan && { plan }) }; }
    return {
        audit,
        save(row, status, actor, plan, witness) {
            const next = { ...plan, status };
            return store.commit(row.revision, updated(row.state, next), audit(status, actor, next), witness);
        }
    };
}

/** Plan-only by default. The store commits each transition and audit entry atomically. */
export default function queueOperations({ store, node, rules, observe, detach, attach, now = Date.now, allowWrites = true, defaultMode }) {
    const byId = new Map(rules.map((rule) => { return [rule.id, rule]; }));
    if (byId.size !== rules.length || rules.some((rule) => { return !validRule(rule); })) {
        throw new Error('Invalid queue action rule or replacement binding');
    }
    const runtime = { store, rules, observe, detach, attach, now, allowWrites, byId, defaultMode };
    const record = records(store, node, now);
    return { tick() { return tick(runtime, record); }, ...queueOperator(runtime, record) };
}
