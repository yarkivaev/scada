const identifier = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/u;
export const capacity = 1024;

function encode(value) { return Buffer.from(value).toString('base64'); }
function decode(value) { return Buffer.from(value, 'base64').toString(); }
function validId(value) { return typeof value === 'string' && identifier.test(value); }
function lease(value) {
    if (typeof value !== 'string' || !/^[1-9]\d{0,18}$/u.test(value)) { throw new Error('Invalid service lease'); }
    return value;
}
function details(metadata) {
    if (!metadata || Object.getPrototypeOf(metadata) !== Object.prototype ||
        !Object.entries(metadata).every(([key, value]) => { return validId(key) && typeof value === 'string'; }) ||
        Buffer.byteLength(JSON.stringify(metadata)) > 1024) {
        throw new TypeError('Invalid service metadata');
    }
    return Object.freeze({ ...metadata });
}
export function serviceRecord({ service, node, url, metadata }) {
    if (!validId(service) || !validId(node) || typeof url !== 'string' || url.length > 512 ||
        !/^https?:\/\/[^/?#@\\\s]+\/?$/u.test(url) || !URL.canParse(url)) {
        throw new TypeError('Invalid service endpoint');
    }
    return Object.freeze({ service, node, url: new URL(url).origin, ...(metadata !== undefined && { metadata: details(metadata) }) });
}
function registration(row, key) {
    try {
        lease(row.lease);
        if (row.value.length > 4096) { return []; }
        const entry = serviceRecord(JSON.parse(decode(row.value)));
        return row.key === key(entry) ? [entry] : [];
    } catch {
        // An unrelated corrupt or unleased row cannot disable discovery.
        return [];
    }
}

export default function serviceRegistry(call, prefix = '/scada/services') {
    const root = prefix.replace(/\/$/u, '');
    if (!root.startsWith('/') || !root.slice(1).split('/').every(validId)) { throw new TypeError('Invalid registry prefix'); }
    function key({ service, node }) { return encode(`${root}/${service}/${node}`); }
    async function grant() { return lease((await call('/v3/lease/grant', { TTL: '15' })).ID); }
    function put(entry, token) { return { key: key(entry), value: encode(JSON.stringify(entry)), lease: token }; }
    return {
        // A single node publishes its healthy endpoints together. Omitted keys
        // expire on their old lease and an old revoke cannot delete replacements.
        async registerBatch(records) {
            if (!Array.isArray(records) || !records.length || records.length > 128) { throw new TypeError('Invalid batch size'); }
            const entries = Array.from(records, serviceRecord);
            if (entries.some(entry => { return entry.node !== entries[0].node; }) || new Set(entries.map(key)).size !== entries.length) {
                throw new TypeError('Expected unique services on one node');
            }
            const token = await grant();
            const success = entries.map(entry => { return { request_put: put(entry, token) }; });
            const result = await call('/v3/kv/txn', { success });
            if (result.succeeded !== true) { throw new Error('Service registration failed'); }
            return token;
        },
        async register(record) {
            const entry = serviceRecord(record);
            const token = await grant();
            await call('/v3/kv/put', put(entry, token));
            return token;
        },
        revoke(token) { return call('/v3/lease/revoke', { ID: lease(token) }); },
        async snapshot() {
            const result = await call('/v3/kv/range', { key: encode(`${root}/`), range_end: encode(`${root}0`), limit: String(capacity) });
            if (result.more || result.kvs?.length > capacity) { throw new Error('Service registry capacity exceeded'); }
            return (result.kvs ?? []).flatMap((row) => { return registration(row, key); });
        }
    };
}
