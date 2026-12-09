import { randomUUID } from 'node:crypto';

function encoded(value) { return Buffer.from(value).toString('base64'); }
function decoded(value) { return Buffer.from(value, 'base64').toString(); }
function range(key) { return { key: encoded(key) }; }
function record(value) { return JSON.parse(decoded(value)); }
function put(key, value) { return { request_put: { key: encoded(key), value: encoded(JSON.stringify(value)) } }; }

function compare(key, revision) {
    return { key: encoded(key), result: 'EQUAL',
        ...(revision === '0' ? { target: 'VERSION', version: '0' } : { target: 'MOD', mod_revision: revision }) };
}

function auditEnd(prefix, cursor) {
    if (!cursor) { return `${prefix}0`; }
    const path = Buffer.from(cursor, 'base64url').toString();
    if (!path.startsWith(`${prefix}/`) || !/^\d+-[a-f0-9-]{36}$/u.test(path.slice(prefix.length + 1))) {
        throw new Error('Invalid queue audit cursor');
    }
    return path;
}

async function verifyGuard(call, key, revision, witness) {
    const response = await call('/v3/kv/txn', {
        compare: [compare(key, revision), ...Object.entries(witness).map(([item, value]) => { return compare(item, value); })],
        success: [{ request_range: range(key) }], failure: []
    });
    return response.succeeded === true;
}

/** An atomic, durable state and audit write for the queue controller. */
export default function queueStore(call, prefix) {
    if (typeof prefix !== 'string' || !prefix.startsWith('/') || prefix.endsWith('/')) {
        throw new TypeError('An isolated etcd prefix is required for queue control');
    }
    const key = `${prefix}/state`;
    return {
        async read() {
            const { kvs } = await call('/v3/kv/range', range(key));
            const row = kvs?.[0];
            return row ? { revision: row.mod_revision, state: record(row.value) } : { revision: '0', state: {} };
        },
        async witness(keys, expected = {}) {
            const { succeeded, responses } = await call('/v3/kv/txn', {
                success: keys.map((item) => { return { request_range: range(item) }; })
            });
            if (!succeeded || responses?.length !== keys.length) { throw new Error('Queue assignment revisions are unavailable'); }
            return Object.fromEntries(keys.map((item, index) => {
                const row = responses[index].response_range?.kvs?.[0];
                if (!row?.mod_revision) { throw new Error('Queue assignment revision is absent'); }
                if (Object.hasOwn(expected, item) && decoded(row.value ?? '') !== JSON.stringify(expected[item])) {
                    throw new Error('Queue topology revision does not match the active configuration');
                }
                return [item, row.mod_revision];
            }));
        },
        guard(revision, witness) { return verifyGuard(call, key, revision, witness); },
        async commit(revision, state, event, witness = {}) {
            const audit = `${prefix}/audit/${event.at}-${randomUUID()}`;
            const response = await call('/v3/kv/txn', {
                compare: [compare(key, revision), ...Object.entries(witness).map(([item, value]) => { return compare(item, value); })],
                success: [put(key, state), put(audit, event)],
                failure: []
            });
            return response.succeeded === true;
        },
        async audit(cursor) {
            const path = `${prefix}/audit`;
            const { kvs, more } = await call('/v3/kv/range', {
                key: encoded(`${path}/`), range_end: encoded(auditEnd(path, cursor)),
                limit: '100', sort_order: 'DESCEND', sort_target: 'KEY'
            });
            const last = kvs?.at(-1);
            return { entries: (kvs ?? []).map(({ value }) => { return record(value); }),
                ...(more && last && { cursor: Buffer.from(last.key, 'base64').toString('base64url') }) };
        }
    };
}
