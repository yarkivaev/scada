function satisfies(rows, check) {
    const row = rows.get(check.key);
    switch (check.target) {
    case 'VERSION': return !row && check.version === '0';
    case 'MOD': return (row?.mod_revision ?? '0') === check.mod_revision;
    case 'VALUE': return row?.value === check.value;
    case 'LEASE': return row?.lease === check.lease;
    default: throw new Error('Unexpected comparison');
    }
}

export default function memoryEtcd() {
    const rows = new Map();
    const leases = new Set();
    let revision = 1;
    let lease = 0;
    let beforeCommit = null;
    function range({ key, range_end:end, limit }) {
        const header = {revision:String(revision)};
        if (end) {
            const raw = value => { return Buffer.from(value,'base64'); };
            const matches = [...rows.values()].filter(row => {
                return raw(row.key).compare(raw(key))>=0 && raw(row.key).compare(raw(end))<0;
            }).sort((a,b) => { return raw(a.key).compare(raw(b.key)); });
            return {header,kvs:matches.slice(0,Number(limit)),more:matches.length>Number(limit)};
        }
        const row = rows.get(key);
        return { header, kvs: row ? [row] : [] };
    }
    function revoke(id) {
        leases.delete(id);
        for (const [key, row] of rows) {
            if (row.lease === id) { rows.delete(key); }
        }
        revision += 1;
    }
    function txn({ compare, success, failure }) {
        if (compare.length) {
            const hook = beforeCommit;
            beforeCommit = null;
            hook?.();
        }
        const succeeded = compare.every((check) => { return satisfies(rows, check); });
        const operations = succeeded ? success : failure;
        if (operations.some((operation) => { return operation.request_put || operation.request_delete_range; })) { revision += 1; }
        const responses = operations.map((operation) => {
            if (operation.request_range) { return { response_range: range(operation.request_range) }; }
            if (operation.request_delete_range) {
                rows.delete(operation.request_delete_range.key);
                return { response_delete_range: {} };
            }
            const row = operation.request_put;
            if (row.lease && !leases.has(row.lease)) { throw new Error('lease not found'); }
            rows.set(row.key, { ...row, mod_revision: String(revision) });
            return { response_put: {} };
        });
        return { header: { revision: String(revision) }, succeeded, responses };
    }
    return {
        revoke,
        atCommit(callback) { beforeCommit = callback; },
        async call(route, request) {
            switch (route) {
            case '/v3/kv/range': return range(request);
            case '/v3/kv/txn': return txn(request);
            case '/v3/lease/grant':
                lease += 1;
                leases.add(String(lease));
                return { ID: String(lease) };
            case '/v3/lease/revoke':
                revoke(request.ID);
                return {};
            default: throw new Error(`Unexpected etcd route: ${route}`);
            }
        }
    };
}
