import { planTopology, predeclaredArchive, topologyDigest, validBindingFreeze } from './topologyLifecycle.js';

const formats = ['exchanges', 'queues', 'bindings', 'parameters', 'policies'];
const guarded = ['dispatching', 'uncertain'];
const allowedComponents = ['shovel', 'federation-upstream', 'federation-upstream-set'];
const gates = ['collection', 'recalculation', 'central', 'access'];

function validObsoleteBindings(rule) {
    if (rule.obsoleteBindings === undefined) { return true; }
    return rule.isolated !== true && Boolean(rule.proofs?.access) && Array.isArray(rule.obsoleteBindings)
        && rule.obsoleteBindings.length > 0 && rule.obsoleteBindings.every((binding) => {
            return binding?.destination_type === 'queue' && binding.destination === rule.queue
                && typeof binding.source === 'string' && binding.source.length > 0 && typeof binding.routing_key === 'string';
        });
}

function validRetirement(rule, desired, archives) {
    return typeof rule.queue === 'string' && rule.queue && typeof rule.archive === 'string' && rule.archive && !archives.has(rule.queue)
        && (rule.archiveExchange === undefined
            ? !desired.queues.some(({ name }) => { return name === rule.archive; })
            : predeclaredArchive(desired, rule.archive, rule.archiveExchange))
        && rule.exclusiveQueueAccess === true && Array.isArray(rule.replacements)
        && validObsoleteBindings(rule)
        && (rule.isolated === true || ((rule.replacements.length > 0 || rule.obsoleteBindings?.length > 0) && Boolean(rule.proofs?.access)));
}

export function topologyConfiguration(config, prefix, vhost) {
    const { desired, desiredKey, retirements = [], parameterRetirements = [], bindingFreezes = [] } = config;
    if (!desired || !formats.every((key) => { return Array.isArray(desired[key]); })
        || !Object.values(desired).every((items) => { return Array.isArray(items) && items.every((item) => {
            return item && (item.vhost === undefined || item.vhost === vhost);
        }); }) || !desired.parameters.every(({ component }) => { return allowedComponents.includes(component); })
        || typeof desiredKey !== 'string' || !desiredKey.startsWith('/') || desiredKey.startsWith(`${prefix}/`) || !Array.isArray(retirements)) {
        throw new Error('Invalid autonomous topology configuration');
    }
    const archives = new Set(retirements.map(({ archive }) => { return archive; }));
    if (archives.size !== retirements.length || new Set(retirements.map(({ queue }) => { return queue; })).size !== retirements.length
        || !retirements.every((rule) => { return validRetirement(rule, desired, archives); })) {
        throw new Error('Invalid autonomous topology retirements');
    }
    if (!Array.isArray(parameterRetirements) || new Set(parameterRetirements.map((rule) => { return rule?.name; })).size !== parameterRetirements.length
        || parameterRetirements.some((rule) => {
            return rule?.component !== 'federation-upstream' || !/^[a-z0-9_.-]+$/u.test(rule.name ?? '') || !/^[a-f0-9]{64}$/u.test(rule.digest ?? '')
                || !gates.every((gate) => { return typeof rule.proofs?.[gate]?.valid === 'string' && typeof rule.proofs?.[gate]?.timestamp === 'string'; });
        })) { throw new Error('Invalid federation upstream retirements'); }
    if (!Array.isArray(bindingFreezes) || new Set(bindingFreezes.map((rule) => { return rule?.queue; })).size !== bindingFreezes.length
        || !bindingFreezes.every((rule) => { return validBindingFreeze(rule, { desired, retirements, vhost, gates }); })) {
        throw new Error('Invalid autonomous binding freezes');
    }
    return { desired, desiredKey, retirements, ...(parameterRetirements.length && { parameterRetirements }), ...(bindingFreezes.length && { bindingFreezes }) };
}

function noShovelReferences(queue, live) {
    return !live.parameters.some(({ component, value }) => {
        return component === 'shovel' && (value?.['src-queue'] === queue || value?.['dest-queue'] === queue
            || (['', undefined].includes(value?.['dest-exchange']) && value?.['dest-exchange-key'] === queue));
    });
}

function freshContinuity(proof, checkpoint) {
    return gates.every((phase) => {
        return proof?.[phase] === true && (!checkpoint || proof.observedAt?.[phase] > checkpoint);
    });
}

function retirementReady(rule, live, proof, checkpoint) {
    return noShovelReferences(rule.queue, live) && (rule.isolated === true || freshContinuity(proof, checkpoint));
}

function observeFreezes(live, rules = []) {
    return rules.map(({ queue }) => {
        const current = live.queues.find(({ name }) => { return name === queue; });
        const namedBindings = live.bindings.filter(({ source, destination, destination_type: type }) => {
            return source && type === 'queue' && destination === queue;
        }).length;
        return { queue, ready: current?.messages_ready ?? null, unacknowledged: current?.messages_unacknowledged ?? null,
            consumers: current?.consumers ?? null, namedBindings };
    });
}

function describe(operation, witness, epoch) {
    const { action, resource, name, archive, archiveExchange, item } = operation;
    const summary = { action, resource, name: name ?? item?.name ?? item?.destination,
        ...(archive && { archive }), ...(archiveExchange && { archiveExchange }), ...(resource === 'binding' && { source: item.source, key: item.routing_key }) };
    return { ...summary, id: topologyDigest([operation, witness, epoch ?? 0]) };
}

function modeOf(state) { return state.mode ?? 'autonomous'; }

function persist(runtime, row, plan, status, witness) {
    const topologyPlan = { ...plan, status };
    const checkpoints = { ...row.state.topologyRetirementCheckpoints };
    if (['applied', 'reobserve'].includes(status) && ['unbind', 'freeze-binding'].includes(plan.action)) { checkpoints[plan.name] = runtime.clock(); }
    if (status === 'applied' && plan.action === 'delete-empty') { delete checkpoints[plan.name]; }
    return runtime.store.commit(row.revision, { ...row.state, topologyPlan, topologyRetirementCheckpoints: checkpoints },
        { at: runtime.clock(), event: `topology:${status}`, actor: plan.actor ?? 'controller', plan: topologyPlan }, witness);
}

async function probe(runtime) {
    const { store, revisionKeys, config, adapter, continuity } = runtime;
    const row = await store.read();
    const [witness, live, proofRows, parameterProofs, freezeProofs] = await Promise.all([
        store.witness(revisionKeys, { [config.desiredKey]: runtime.revision }), adapter.inventory(),
        Promise.all(config.retirements.map(async (rule) => { return [rule.queue, rule.proofs ? await continuity(rule) : {}]; })),
        Promise.all((config.parameterRetirements ?? []).map(async (rule) => { return [rule.name, await continuity(rule)]; })),
        Promise.all((config.bindingFreezes ?? []).map(async (rule) => { return [rule.queue, await continuity(rule)]; }))
    ]);
    const proofs = Object.fromEntries(proofRows);
    const upstreamProofs = Object.fromEntries(parameterProofs);
    const bindingProofs = Object.fromEntries(freezeProofs);
    const plan = planTopology(config.desired, live, { retirements: config.retirements,
        canRetire(rule) { return retirementReady(rule, live, proofs[rule.queue], row.state.topologyRetirementCheckpoints?.[rule.queue]); },
        bindingFreezes: config.bindingFreezes,
        canFreeze(rule) {
            return noShovelReferences(rule.queue, live)
                && freshContinuity(bindingProofs[rule.queue], row.state.topologyRetirementCheckpoints?.[rule.queue]);
        },
        parameterRetirements: config.parameterRetirements,
        canRetireParameter(rule) { return gates.every((phase) => { return upstreamProofs[rule.name]?.[phase] === true; }); }
    });
    if (plan.operation?.action === 'freeze-binding' && modeOf(row.state) !== 'approval') {
        plan.blockers.push({ queue: plan.operation.item.destination, blocked: 'freeze-approval-required' });
        plan.operation = null;
    }
    const bindingFreezes = observeFreezes(live, config.bindingFreezes);
    runtime.report({ ready: true, blockers: plan.blockers, ...(bindingFreezes.length && { bindingFreezes }) });
    return { ...plan, witness, row };
}

async function settle(runtime, plan, result) {
    /* eslint-disable no-await-in-loop -- A mode change can race with a completed broker request. */
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const row = await runtime.store.read();
        if (row.state.topologyPlan?.id !== plan.id || row.state.topologyPlan.status !== 'dispatching'
            || await persist(runtime, row, plan, result)) { return; }
    }
    /* eslint-enable no-await-in-loop */
    throw new Error('Could not settle the fenced topology operation');
}

async function dispatch(runtime, row, operation, plan, witness) {
    if (!await persist(runtime, row, plan, 'dispatching', witness)) { return; }
    async function guard() {
        const current = await runtime.store.read();
        return current.state.topologyPlan?.id === plan.id && current.state.topologyPlan.status === 'dispatching'
            && current.state.epoch === row.state.epoch && modeOf(current.state) !== 'observe'
            && (operation.action !== 'freeze-binding' || modeOf(current.state) === 'approval')
            && runtime.store.guard(current.revision, witness);
    }
    let result = 'uncertain';
    let failure;
    try { result = await runtime.adapter.apply(operation, guard) ? 'applied' : 'stale'; } catch (error) {
        // Keep the operation fenced without storing arbitrary broker errors in etcd.
        failure = /^BROKER_(?:HTTP_[0-9]{3}|TRANSPORT)$/u.test(error.code ?? '') ? error.code : 'OUTCOME_UNKNOWN';
    }
    await settle(runtime, { ...plan, ...(failure && { failure }) }, result);
}

async function advance(runtime, { operation, witness, row }) {
    if (!operation || !runtime.allowWrites || modeOf(row.state) === 'observe') { return; }
    const prior = row.state.topologyPlan;
    if (guarded.includes(prior?.status)) { return; }
    const plan = describe(operation, witness, row.state.epoch);
    if (modeOf(row.state) === 'approval' && prior?.id === plan.id && prior.status === 'canceled') { return; }
    if (modeOf(row.state) === 'approval' && !(prior?.id === plan.id && prior.status === 'approved' && prior.approvalEpoch === (row.state.epoch ?? 0))) {
        if (prior?.id !== plan.id || prior.status !== 'proposed') { await persist(runtime, row, plan, 'proposed', witness); }
        return;
    }
    await dispatch(runtime, row, operation, { ...plan, ...(prior?.id === plan.id && { actor: prior.actor }) }, witness);
}

function operator(runtime) {
    return {
        async approve(id, actor) {
            const { row, operation, witness } = await probe(runtime);
            const plan = row.state.topologyPlan;
            if (modeOf(row.state) !== 'approval' || plan?.status !== 'proposed' || plan.id !== id || !operation
                || describe(operation, witness, row.state.epoch).id !== id
                || !await persist(runtime, row, { ...plan, actor, approvalEpoch: row.state.epoch ?? 0 }, 'approved', witness)) {
                throw new Error('Topology plan is absent or stale');
            }
            return { ...plan, actor, status: 'approved' };
        },
        async cancel(id, actor) {
            const row = await runtime.store.read();
            const plan = row.state.topologyPlan;
            if (plan?.id !== id || !['proposed', 'approved'].includes(plan.status)
                || !await persist(runtime, row, { ...plan, actor }, 'canceled')) { throw new Error('Topology plan cannot be canceled'); }
            return { ...plan, status: 'canceled' };
        },
        async resolve(id, actor, fenced) {
            const row = await runtime.store.read();
            const plan = row.state.topologyPlan;
            if (modeOf(row.state) !== 'observe' || fenced !== true || plan?.id !== id || !guarded.includes(plan.status)) {
                throw new Error('Pause topology and fence the previous writer before resolving');
            }
            const { witness } = await probe(runtime);
            if (!await persist(runtime, row, { ...plan, actor }, 'reobserve', witness)) { throw new Error('Topology plan changed'); }
            return { ...plan, status: 'reobserve' };
        }
    };
}

export default function autonomousTopology({ config, store, revisionKeys, adapter, allowWrites, continuity, clock }) {
    const revision = topologyDigest(config);
    let report = { ready: false, blockers: [] };
    const runtime = { config, store, revisionKeys: [...new Set([...revisionKeys, config.desiredKey])],
        adapter, allowWrites, continuity, clock, revision, report(value) { report = value; } };
    return {
        async tick() {
            const snapshot = await probe(runtime).catch(() => {
                runtime.report({ ready: false, blockers: [{ blocked: 'inventory-or-etcd-unavailable' }] });
                return null;
            });
            if (snapshot) { await advance(runtime, snapshot); }
        },
        health() { return { ...report, revision }; },
        ...operator(runtime)
    };
}
