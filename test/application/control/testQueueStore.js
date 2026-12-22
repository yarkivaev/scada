import assert from 'node:assert/strict';

describe('durable queue operations state', () => {
    it('commits audit and state in one revision-checked etcd transaction', async () => {
        const { default: queueStore } = await import('../../../src/application/control/queueStore.js');
        const encoded = (value) => {return Buffer.from(value).toString('base64')};
        const decoded = (value) => {return Buffer.from(value, 'base64').toString()};
        const root = '/installation/queues/edge';
        const event = { at: 1730000000000, actor: 'operator', event: 'approved' };
        const stored = { mode: 'approval', epoch: 1 };
        let writes = 0;
        const store = queueStore(async (route, input) => {
            if (route === '/v3/kv/range') {
                assert.equal(decoded(input.key), `${root  }/state`);
                return { kvs: [{ mod_revision: '42', value: encoded(JSON.stringify(stored)) }] };
            }
            assert.equal(route, '/v3/kv/txn');
            assert.equal(decoded(input.compare[0].key), `${root  }/state`);
            assert.equal(input.compare[0].mod_revision, '42');
            assert.equal(input.compare[1].mod_revision, '30');
            assert.equal(decoded(input.compare[1].key), '/installation/catalog');
            const [state, history] = input.success.map(({ request_put: put }) => {return put});
            assert.equal(decoded(state.key), `${root  }/state`);
            assert.match(decoded(history.key), /^\/installation\/queues\/edge\/audit\/1730000000000-/u);
            assert.deepEqual(JSON.parse(decoded(history.value)), event);
            writes += 1;
            return { succeeded: writes === 1 };
        }, root);
        assert.deepEqual(await store.read(), { revision: '42', state: stored });
        assert.equal(await store.commit('42', stored, event, { '/installation/catalog': '30' }), true);
        assert.equal(await store.commit('42', stored, event, { '/installation/catalog': '30' }), false);
    });
    it('paginates an audit scope without walking into another controller', async () => {
        const { default: queueStore } = await import('../../../src/application/control/queueStore.js');
        const first = '/plant/queue/audit/1730000000000-00000000-0000-0000-0000-000000000001';
        const encode = (value) => { return Buffer.from(value).toString('base64'); };
        const limits = [];
        const store = queueStore(async (_route, input) => {
            limits.push(Buffer.from(input.range_end, 'base64').toString());
            return { more: limits.length === 1, kvs: [{ key: encode(first), value: encode('{"event":"proposal"}') }] };
        }, '/plant/queue');
        const page = await store.audit();
        assert.ok(page.cursor);
        assert.equal((await store.audit(page.cursor)).cursor, undefined);
        assert.deepEqual(limits, ['/plant/queue/audit0', first]);
        await assert.rejects(store.audit(Buffer.from('/another/queue/state').toString('base64url')), /cursor/u);
    });
});
