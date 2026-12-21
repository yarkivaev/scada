import assert from 'node:assert/strict';
import { controlClient, controlStore, createOnlyJSON, reconcile, serviceRegistry } from '../../src/application/control/index.js';
const call = controlClient({ endpoints: [process.env.ETCD_TEST_URL ?? 'http://127.0.0.1:32379'] });
const prefix = `/integration/${Date.now()}`;
const first = controlStore(call, prefix);
const second = controlStore(call, prefix);
await first.publish({ version: '1', nodes: [{ id: 'a', capacity: 10 }], tasks: [{ taskId: 's', spec: { adapter: 'test' } }] });
await first.report('a', { nodeId: 'a', receivedAt: Date.now(), tasks: [] });
assert.equal(await reconcile(first, 'one'), true);
assert.equal(await reconcile(second, 'two'), false);
assert.equal((await first.assignment('a')).assignments.length, 1);
const token = await first.acquire();
const view = await first.read();
await call('/v3/lease/revoke', { ID: token.lease });
assert.ok(await second.acquire());
assert.equal(await first.commit(token, view, { a: { generation: 99, assignments: [] } }), false);
await assert.rejects(first.publish({ version: '2', nodes: [], tasks: [] }, '0'), /conflict/u);
process.stdout.write('etcd publication, election, assignment and expired-leader fencing passed\n');

const registry = createOnlyJSON(call, `${prefix}/fixtures/`);
const record = { owner: 'fixture-west' };
assert.deepEqual(await registry.reserve('sample', record), { won: true, record });
assert.deepEqual(await registry.reserve('sample', { owner: 'fixture-east' }), { won: false, record });
assert.deepEqual(await registry.list(), [{ id: 'sample', record }]);
process.stdout.write('etcd create-only JSON reservation preserves the winning value\n');

const directory = serviceRegistry(call, `${prefix}-services`);
const entry = { service: 'reports', node: 'north', url: 'http://north:9000', metadata: { version: '1' } };
const older = await directory.register(entry);
const current = await directory.register(entry);
await directory.revoke(older);
assert.deepEqual(await directory.snapshot(), [entry]);
await directory.revoke(current);
assert.deepEqual(await directory.snapshot(), []);

const additional = { ...entry, service: 'summary' };
const group = await directory.registerBatch([entry, additional]);
assert.deepEqual(await directory.snapshot(), [entry, additional]);
const replacement = await directory.registerBatch([additional]);
await directory.revoke(group);
assert.deepEqual(await directory.snapshot(), [additional]);
await directory.revoke(replacement);
assert.deepEqual(await directory.snapshot(), []);

await import('./controlEtcdAuth.js');

const { default: queueControlContainer } = await import('./queueControlContainer.js');
await queueControlContainer(call);
