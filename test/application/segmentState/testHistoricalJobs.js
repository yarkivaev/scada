import assert from 'node:assert/strict';
import memoryEtcd from '../../helpers/memoryEtcd.js';

const request = {
    targetId: 'demo/phase',
    commandId: 'history-7',
    range: { start: 10, end: 20 },
    requiredContext: { start: 0, end: 30 },
    requiredPosition: 2,
    rulesVersion: '3',
    input: { reference: 'observations/demo/7' }
};

let historicalJobs;

function withRange(etcd) {
    const rows = new Map();
    return async (path, body) => {
        if (body.range_end) {
            const from = Buffer.from(body.key, 'base64').toString();
            const end = Buffer.from(body.range_end, 'base64').toString();
            const keys = [...rows.keys()].sort().filter(key => { return key >= from && key < end; });
            const limit = Number(body.limit);
            return { more: keys.length > limit, kvs: keys.slice(0, limit).map(key => { return rows.get(key); }) };
        }
        const result = await etcd.call(path, body);
        if (path === '/v3/kv/txn' && result.succeeded) {
            for (const operation of body.success) {
                if (operation.request_put) {
                    const { request_put: row } = operation;
                    rows.set(Buffer.from(row.key, 'base64').toString(), row);
                }
                if (operation.request_delete_range) {
                    rows.delete(Buffer.from(operation.request_delete_range.key, 'base64').toString());
                }
            }
        }
        return result;
    };
}

describe('etcd historical jobs', () => {
    before(async () => {
        ({ default: historicalJobs } = await import('../../../src/infrastructure/persistence/etcd/historicalJobs.js'));
    });

    it('preserves the first route across restarted workers and rejects different content with the same ID', async () => {
        const { call } = memoryEtcd();
        const edge = historicalJobs(call);
        const first = await edge.register(request, 'central');
        const restarted = historicalJobs(call);
        assert.deepEqual(await restarted.register(request, 'local'), first);
        assert.deepEqual(await restarted.read(request.targetId, request.commandId), first);
        assert.equal(first.route, 'central');
        await assert.rejects(restarted.register({ ...request, input: { reference: 'different' } }, 'central'), {
            code: 'HISTORICAL_ID_REUSED'
        });
    });

    it('returns the winning prepared proposal to workers that race on the same job', async () => {
        const { call } = memoryEtcd();
        const first = historicalJobs(call);
        const second = historicalJobs(call);
        const admitted = await first.register(request, 'central');
        const [left, right] = await Promise.all([
            first.update(admitted, { proposal: { commandId: 'first' } }),
            second.update(admitted, { proposal: { commandId: 'second' } })
        ]);
        assert.deepEqual(left, right);
        assert.equal(left.proposal.commandId, 'first');
        assert.notEqual(left.version, admitted.version);
        const finished = await second.update(left, { status: 'committed', result: { position: 3 } });
        assert.deepEqual(await first.update(left, { proposal: null, minimumPosition: 4 }), finished);
    });

    it('paginates pending work and removes completed requests from the replay queue', async () => {
        const call = withRange(memoryEtcd());
        const edge = historicalJobs(call);
        const original = await edge.register(request, 'central');
        const other = await edge.register({ ...request, commandId: 'another-request' }, 'central');
        await edge.register({ ...request, commandId: 'local-work' }, 'local');
        const restarted = historicalJobs(call);
        const page = await restarted.pending('central', { limit: 1 });
        const rest = await restarted.pending('central', { after: page.after, limit: 1 });
        assert.deepEqual(new Set([...page.items, ...rest.items].map(job => { return job.request.commandId; })),
            new Set([request.commandId, 'another-request']));
        assert.equal(rest.after, null);
        await restarted.update(original, { status: 'delivered' });
        assert.deepEqual(await restarted.pending('central'), { items: [other], after: null });
    });
});
