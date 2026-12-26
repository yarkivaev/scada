import { createHash } from 'node:crypto';
import { decide, validate } from './memberPlan.js';
import { ensure, hash } from './guards.js';

export async function verifySnapshot(stream, expected) {
    const whole = createHash('sha256');
    const database = createHash('sha256');
    let trailer = Buffer.alloc(0);
    let size = 0;
    for await (const chunk of stream) {
        whole.update(chunk);
        size += chunk.length;
        const bytes = Buffer.concat([trailer, chunk]);
        database.update(bytes.subarray(0, Math.max(0, bytes.length - 32)));
        trailer = bytes.subarray(-32);
    }
    ensure(size > 4096 && size % 4096 === 32 && whole.digest('hex') === expected &&
        database.digest().equals(trailer), 'Invalid snapshot');
    return expected;
}

function encode(value) { return Buffer.from(value).toString('base64'); }
const intent = encode('/scada/fleet/v1/membership');
const turn = encode('/scada/fleet/v1/turn');

async function observe(plan, clients) {
    const probes = await Promise.all(clients.map(call => { return call('/v3/maintenance/status', {}).catch(() => { return null; }); }));
    const index = probes.findIndex(row => {
        return row && row.header.cluster_id === plan.cluster && row.header.member_id === row.leader && !row.isLearner;
    });
    ensure(index >= 0, 'LeaderUnavailable');
    const call = clients[index];
    const view = await call('/v3/cluster/member/list', { linearizable: true });
    ensure(view.header.member_id === probes[index].leader, 'LeaderChanged');
    return { call, decision: decide(plan, { ...view, statuses: probes.filter(Boolean) }) };
}

async function reserve(call, plan, decision) {
    const { kvs } = await call('/v3/kv/range', { key: intent });
    const value = encode(hash(plan));
    ensure(kvs?.[0]?.value === value || (!kvs?.length && !decision.joined && decision.action !== 'Ready'), 'Conflicting membership intent');
    const { ID } = await call('/v3/lease/grant', { TTL: '60' });
    ensure(ID, 'MissingLease');
    const compare = [{ key: intent, target: 'MOD', mod_revision: kvs?.[0]?.mod_revision ?? '0' },
        { key: turn, target: 'VERSION', version: '0' }];
    const success = [{ request_put: { key: turn, value: encode(`membership-${ID}`), lease: ID } },
        { request_put: { key: intent, value } }];
    ensure((await call('/v3/kv/txn', { compare, success })).succeeded, 'TurnBusy');
    return ID;
}

async function advance(call, plan, decision) {
    const root = '/v3/cluster/member';
    if (decision.action === 'Add') { await call(`${root}/add`, { peerURLs: [plan.add.peer], isLearner: true }); }
    if (decision.action === 'Promote') { await call(`${root}/promote`, { ID: decision.joined }); }
    if (decision.action === 'Transfer') { await call('/v3/maintenance/transfer-leadership', { targetID: decision.target }); }
    if (decision.action === 'Remove') { await call(`${root}/remove`, { ID: plan.remove }); }
    if (decision.action === 'Ready') {
        await call('/v3/kv/txn', { compare: [{ key: intent, target: 'VALUE', value: encode(hash(plan)) }],
            success: [{ request_delete_range: { key: intent } }] });
    }
}

async function perform(plan, clients, call, decision) {
    const lease = await reserve(call, plan, decision);
    try {
        const again = await observe(plan, clients);
        ensure(again.call === call && hash(again.decision) === hash(decision), 'MembershipChanged');
        const held = await call('/v3/kv/range', { key: turn });
        ensure(held.kvs?.[0]?.lease === lease, 'TurnExpired');
        await advance(call, plan, decision);
    } finally {
        await call('/v3/lease/revoke', { ID: lease }).catch(() => { return false; });
    }
    return decision;
}

export async function reconcileMembers(plan, clients, options = {}) {
    validate(plan, options.protocol);
    const { call, decision } = await observe(plan, clients);
    if (!options.apply) { return decision; }
    ensure(options.verified === plan.snapshot, 'Missing verified snapshot');
    if (decision.action === 'Ready' && !(await call('/v3/kv/range', { key: intent })).kvs?.length) { return decision; }
    return perform(plan, clients, call, decision);
}
