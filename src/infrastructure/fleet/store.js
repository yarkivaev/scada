import { gunzipSync, gzipSync } from 'node:zlib';
import { createHash } from 'node:crypto';

const root = '/scada/fleet/v1/';
const control = '/scada/control/';
function encode(value) { return Buffer.from(value).toString('base64'); }
function decode(value) { return Buffer.from(value, 'base64').toString(); }
function key(path) { return encode(root + path); }
function equal(path, mod) { return { key: key(path), target: 'MOD', result: 'EQUAL', mod_revision: String(mod ?? 0) }; }
function put(path, data) { return { request_put: { key: key(path), value: encode(data) } }; }
function get(path, prefix = false) {
    return { request_range: { key: encode(path), ...(prefix && { range_end: encode(`${path.slice(0, -1)}0`) }) } };
}
function unpack(value) {
    const desired = JSON.parse(gunzipSync(Buffer.from(value, 'base64'), { maxOutputLength: 1500000 }));
    const { revision, ...body } = desired;
    if (createHash('sha256').update(JSON.stringify(body)).digest('hex') !== revision) { throw new Error('Invalid revision'); }
    return desired;
}
function pack(desired) {
    const raw = JSON.stringify(desired);
    if (Buffer.byteLength(raw) > 1500000) { throw new Error('Uncompressed fleet revision too large'); }
    const bytes = gzipSync(raw);
    if (bytes.length > 750000) { throw new Error('Fleet revision too large'); }
    return bytes;
}

function snapshot(rows, records) {
    const [target] = rows(0);
    const [turn] = rows(1);
    return { desired: target && unpack(target.value), mod: target?.mod_revision,
        owner: turn && decode(turn.value), turn: turn?.mod_revision,
        reports: records(2), assignments: records(3), collectors: records(4) };
}

export function store(call) {
    function txn(compare, success) {
        return call('/v3/kv/txn', { compare, success, failure: [] });
    }
    async function read(node) {
        const ops = [get(`${root}desired`), get(`${root}turn`), get(`${root}reports/${node ?? ''}`, !node)];
        ops.push(get(`${control}assignments/${node ?? ''}`, !node), get(`${control}reports/${node ?? ''}`, !node));
        const { responses } = await txn([], ops);
        function rows(i) { return responses[i]?.response_range?.kvs ?? []; }
        function records(i) { return Object.fromEntries(rows(i).map(row =>
            { return [decode(row.key).split('/').pop(), JSON.parse(decode(row.value))]})); }
        return snapshot(rows, records);
    }
    return {
        read,
        async publish(desired, expected) {
            const result = await call('/v3/kv/range', { key: key('desired') });
            const current = result.kvs?.[0];
            const previous = current && unpack(current.value).revision;
            if (previous === desired.revision) { return previous; }
            if (expected !== undefined && expected !== (previous ?? 'initial')) { throw new Error('Unexpected previous revision'); }
            const bytes = pack(desired);
            const response = await txn([equal('desired', current?.mod_revision)], [put('desired', bytes)]);
            if (!response.succeeded) { throw new Error('Concurrent publication'); }
            return desired.revision;
        },
        async claim(view, node) {
            if (view.owner && view.owner !== node) { return false; }
            const { ID } = await call('/v3/lease/grant', { TTL: '180' });
            if (!ID) { throw new Error('Missing rollout lease'); }
            const write = put('turn', node);
            write.request_put.lease = ID;
            const result = await txn([equal('desired', view.mod), equal('turn', view.turn)], [write]);
            return Boolean(result.succeeded);
        },
        async report(view, node, row, release) {
            const tests = [equal('desired', view.mod)];
            const writes = [put(`reports/${node}`, JSON.stringify(row))];
            if (row.phase === 'Updating') {
                tests.push({ key: key('turn'), target: 'VALUE', result: 'EQUAL', value: encode(node) });
            }
            if (release) {
                if (view.owner !== node) { throw new Error('Not owner'); }
                tests.push(equal('turn', view.turn));
                writes.push({ request_delete_range: { key: key('turn') } });
            }
            return Boolean((await txn(tests, writes)).succeeded);
        }
    };
}
