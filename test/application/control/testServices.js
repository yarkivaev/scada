import assert from 'node:assert/strict';
import { serviceGateway, serviceRegistry } from '@yarkivaev/scada/control';

const local = { service: 'archive', node: 'a', url: 'https://host-a:8080' };
const remote = { ...local, node: 'b', url: 'http://host-b' };

describe('service routing', () => {
    it('bounds discovery, skips corrupt rows, and publishes only leased endpoint metadata', async () => {
        const calls = [];
        const registry = serviceRegistry(async (route, body) => {
            calls.push([route, body]);
            if (route.endsWith('/range')) {
                const row = calls[1][1];
                return { kvs: [row, { ...row, lease: '0' }, { ...row, key: 'invalid' }, { ...row, value: '?' }] };
            }
            return { ID: '456' };
        });
        const lease = await registry.register({ ...local, unrelated: 'secret' });
        assert.deepEqual(calls[0], ['/v3/lease/grant', { TTL: '15' }]);
        assert.deepEqual(await registry.snapshot(), [local]);
        assert.equal(Buffer.from(calls[1][1].key, 'base64').toString(), '/scada/services/archive/a');
        assert.equal(calls[2][1].limit, '1024');
        await registry.revoke(lease);
        assert.deepEqual(calls.at(-1), ['/v3/lease/revoke', { ID: '456' }]);
        await assert.rejects(serviceRegistry(async () => { return { more: true }; }).snapshot(), /capacity/u);
    });
    it('shares one lease and one transaction across the services of a single node', async () => {
        const calls = [];
        const registry = serviceRegistry(async (path, body) => {
            calls.push([path, body]);
            return { ID: '99', succeeded: true };
        });
        const report = { ...local, service: 'report' };
        const invalid = [[], [local, remote], [local, local], [local, { ...report, url: 'bad' }],
            Array.from({ length: 129 }, (unused, i) => { return { ...local, service: String(i) }; })];
        await Promise.all(invalid.map(rows => { return assert.rejects(registry.registerBatch(rows), TypeError); }));
        assert.equal(calls.length, 0);
        assert.equal(await registry.registerBatch([local, report]), '99');
        assert.equal(calls.length, 2);
        assert.deepEqual(calls[0], ['/v3/lease/grant', { TTL: '15' }]);
        assert.equal(calls[1][0], '/v3/kv/txn');
        const entries = calls[1][1].success.map(({ request_put: put }) => {
            assert.equal(put.lease, '99');
            return JSON.parse(Buffer.from(put.value, 'base64').toString());
        });
        assert.deepEqual(entries, [local, report]);
        const failed = serviceRegistry(async () => { return { ID: '99', succeeded: false }; });
        await assert.rejects(failed.registerBatch([local]), /registration/u);
    });
    it('rejects malformed identities, credentials and oversized records before accessing etcd', async () => {
        const registry = serviceRegistry(assert.fail);
        await Promise.all([{ service: '../' }, { url: 'http://user:pass@hostname' }, { url: 'http://example/?token=secret' },
            { metadata: { version: 'v'.repeat(1024) } }].map((bad) => { return assert.rejects(registry.register({ ...local, ...bad }), TypeError); }));
    });
    it('atomically selects local first and removes absent nodes', () => {
        const gateway = serviceGateway({ node: local.node });
        gateway.replace([remote, local]);
        assert.throws(() => { gateway.replace([remote, remote]); }, /Duplicate/u);
        assert.deepEqual(gateway.candidates('archive'), [local, remote]);
        gateway.replace([remote]);
        assert.deepEqual(gateway.candidates('archive'), [remote]);
        assert.deepEqual(gateway.candidates('unknown'), []);
    });
});
