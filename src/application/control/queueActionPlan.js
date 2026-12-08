import { createHash } from 'node:crypto';

const lifetime = 900000;
export const open = ['proposed', 'approved', 'applying', 'dispatching', 'verifying', 'uncertain'];
const checks = ['collection', 'recalculation', 'central'];

function normalized(value) {
    if (Array.isArray(value)) { return value.map(normalized); }
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.keys(value).sort().map((key) => { return [key, normalized(value[key])]; }));
    }
    return value;
}

function digest(data) { return createHash('sha256').update(JSON.stringify(normalized(data))).digest('hex'); }

export function identity(binding) {
    const { source, queue, key, arguments: options = {} } = binding;
    return { source, queue, key, arguments: options };
}

export function bindingKey(binding) { return digest(identity(binding)); }

export function matches(left, right) { return bindingKey(left) === bindingKey(right); }
export function existing(snapshot, binding) { return snapshot.bindings.find((row) => { return matches(row, binding); }); }

export function validRule({ id, binding, replacement }) {
    return [id, binding?.source, binding?.queue, replacement?.queue].every((item) => { return typeof item === 'string' && item.length > 0; })
        && binding.queue !== replacement.queue && typeof binding.key === 'string'
        && matches({ ...binding, queue: replacement.queue }, replacement);
}

export function evidence(snapshot, plan) { return snapshot.continuityByRule?.[plan.rule ?? plan.id] ?? snapshot.continuity; }

export function protectedBy(snapshot, plan) {
    const continuity = evidence(snapshot, plan);
    return checks.every((name) => { return continuity?.[name] === true; })
        && existing(snapshot, plan.replacement)
        && snapshot.health.some(({ queue, state }) => { return queue === plan.replacement.queue && state === 'healthy'; });
}

export function unused(snapshot, binding) {
    return snapshot.health.some(({ queue, reason, confirmed }) => {
        return queue === binding.queue && reason === 'no-consumer' && confirmed === true;
    });
}

export function full(snapshot, now) {
    return snapshot.complete === true && snapshot.quorum === true && typeof snapshot.revision === 'string'
        && snapshot.revision.length > 0 && snapshot.at <= now && now - snapshot.at <= 90000;
}

export function candidate(rule, snapshot, now, { action = 'detach', original } = {}) {
    const data = { rule: rule.id, action, revision: snapshot.revision, binding: rule.binding,
        replacement: identity(rule.replacement), expiresAt: now + lifetime, ...(original && { original }) };
    return { ...data, id: digest(data), status: 'proposed' };
}

export function find(state, id) { return state.plans?.find((plan) => { return plan.id === id; }); }

export function postcondition(snapshot, plan, now) {
    const present = Boolean(existing(snapshot, plan.binding));
    if (!full(snapshot, now) || snapshot.revision !== plan.revision || present !== (plan.action === 'attach')) { return 'uncertain'; }
    const times = evidence(snapshot, plan)?.observedAt;
    const progressed = checks.every((name) => { return times?.[name] > plan.dispatchedAt; });
    if (progressed && protectedBy(snapshot, plan)) { return 'applied'; }
    return now - plan.dispatchedAt < 90000 ? 'verifying' : 'uncertain';
}
