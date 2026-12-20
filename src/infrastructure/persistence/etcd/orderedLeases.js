import { commandError } from '../../../application/segmentState/segmentCommand.js';

function stale() { return commandError('STALE_OWNERSHIP', 'Lease missing or changed'); }
function encode(value) { return Buffer.from(value).toString('base64'); }

function decode(row, key) {
    if (!row) { return null; }
    if (row.key !== key || !/^-?[1-9]\d*$/u.test(row.lease) || !/^[1-9]\d*$/u.test(row.mod_revision)) {
        throw new Error('Invalid lease binding');
    }
    const worker = Buffer.from(row.value, 'base64').toString();
    if (!worker.length || worker.length > 240) { throw new Error('Invalid worker identity'); }
    return { worker, revision: row.mod_revision, lease: row.lease };
}

function assignments(checked, key) {
    return async function lookup(ids) {
        const success = ids.map(id => { return { request_range: { key: key(id), serializable: false } }; });
        const view = await checked('/v3/kv/txn', { compare: [], success, failure: [] });
        if (!view.succeeded || view.responses?.length !== ids.length) { throw new Error('Incomplete assignment transaction'); }
        return new Map(ids.map((id, index) => {
            const range = view.responses[index].response_range;
            if (!range || range.more || Number(range.count ?? 0) !== (range.kvs?.length ?? 0)) { throw new Error('Invalid range'); }
            return [id, decode(range.kvs?.[0], key(id))];
        }));
    };
}

// One expiring key per configured target. Keys contain an authenticated
// session identity only. No offsets, segment contents or receipts.
export default function orderedLeases({ call, prefix, clusterId, targets, ttl = 20 }) {
    if (!/^\/[a-z0-9/-]+$/u.test(prefix) || !/^[1-9]\d*$/u.test(clusterId) ||
        !Number.isSafeInteger(ttl) || ttl < 10 || ttl > 120) { throw new Error('Invalid lease scope'); }
    const keys = new Map(targets.map(target => { return [target, encode(`${prefix}/${encodeURIComponent(target)}`)]; }));
    function key(id) {
        if (!keys.has(id)) { throw new Error('Unassigned target'); }
        return keys.get(id);
    }
    async function checked(path, data) {
        const reply = await call(path, data);
        const response = reply.result ?? reply;
        if (response.header?.cluster_id !== clusterId) { throw new Error('Wrong control cluster'); }
        return response;
    }
    const lookup = assignments(checked, key);
    async function active(id, worker) {
        const owner = (await lookup([id])).get(id);
        if (!owner || owner.worker !== worker) { throw stale(); }
        return owner;
    }
    async function renew(id, worker) {
        const owner = await active(id, worker);
        const renewed = await checked('/v3/lease/keepalive', { ID: owner.lease });
        if (renewed.ID !== owner.lease || !(Number(renewed.TTL) > 0)) { throw stale(); }
        return owner;
    }
    async function claim(id, worker) {
        if (typeof worker !== 'string' || !worker.length || worker.length > 240) { throw stale(); }
        const existing = (await lookup([id])).get(id);
        if (existing) { return renew(id, worker); }
        const { ID } = await checked('/v3/lease/grant', { TTL: ttl });
        if (!ID || ID === '0') { throw stale(); }
        const address = key(id);
        const created = await checked('/v3/kv/txn', {
            compare: [{ key: address, target: 'VERSION', result: 'EQUAL', version: '0' }],
            success: [{ request_put: { key: address, value: encode(worker), lease: ID } }], failure: []
        });
        if (!created.succeeded) { throw stale(); }
        return active(id, worker);
    }
    async function release(id, worker) {
        const owner = await active(id, worker);
        const result = await checked('/v3/kv/txn', {
            compare: [{ key: key(id), target: 'MOD', result: 'EQUAL', mod_revision: owner.revision }],
            success: [{ request_delete_range: { key: key(id) } }], failure: []
        });
        return { released: result.succeeded === true };
    }
    return { claim, renew, active, release, lookup };
}
