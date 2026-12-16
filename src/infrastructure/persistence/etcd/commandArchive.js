import { randomUUID } from 'node:crypto';

function encode(text) { return Buffer.from(text).toString('base64'); }
function decode(row) { return JSON.parse(Buffer.from(row.value, 'base64').toString()); }
function marker(root) { return encode(`${root}/command-archive`); }

export function checkArchive(root, archive, row) {
    const key = marker(root);
    if (!row) { return { compare: { key, target: 'VERSION', result: 'EQUAL', version: '0' } }; }
    if (!archive || !row.mod_revision || typeof decode(row) !== 'string' || !decode(row)) { throw new Error('Command archive required'); }
    return { token: decode(row), compare: { key, target: 'MOD', result: 'EQUAL', mod_revision: row.mod_revision } };
}

async function archiveGuard(call, root, archive) {
    const result = await call('/v3/kv/range', { key: marker(root) });
    return checkArchive(root, archive, result.kvs?.[0]);
}

// A successful save is durable before the etcd CAS. An interrupted CAS leaves an identical
// immutable copy. A stale admission cannot recreate the removed key across this marker.
export async function retireCommands(call, root, archive, kind, keep) {
    if (!archive || !['prepared', 'receipts'].includes(kind) || !Number.isSafeInteger(keep) || keep < 1) {
        throw new TypeError('Invalid command retention');
    }
    const guard = await archiveGuard(call, root, archive);
    const prefix = `${root}/${kind}/`;
    const result = await call('/v3/kv/range', { key: encode(prefix), range_end: encode(`${root}/${kind}0`),
        sort_order: 'ASCEND', sort_target: 'MOD', limit: '8' });
    const rows = (result.kvs ?? []).slice(0, Math.max(0, Number(result.count) - keep));
    if (!rows.length) { return 0; }
    const entries = rows.map(row => {
        const key = Buffer.from(row.key, 'base64').toString();
        if (!key.startsWith(prefix) || !row.mod_revision || !decode(row).fingerprint) { throw new Error('Invalid command entry'); }
        return { key, value: row.value };
    });
    const token = randomUUID();
    await archive.save(root, guard.token, token, entries);
    const transaction = await call('/v3/kv/txn', {
        compare: [guard.compare, ...rows.map(({ key, mod_revision: revision }) => {
            return { key, target: 'MOD', result: 'EQUAL', mod_revision: revision };
        })],
        success: [{ request_put: { key: marker(root), value: encode(JSON.stringify(token)) } },
            ...rows.map(({ key }) => { return { request_delete_range: { key } }; })],
        failure: []
    });
    return transaction.succeeded ? rows.length : 0;
}
