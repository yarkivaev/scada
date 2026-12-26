import assert from 'node:assert/strict';
import { controlClient } from '@yarkivaev/scada/control';
import { hash, reconcile, store } from '@yarkivaev/scada/fleet';

const db = store(controlClient({ endpoints: [process.env.ETCD_TEST_URL] }));
const body = { catalog: { version: 'demo' }, nodes: { north: [], south: [] } };
const desired = { ...body, revision: hash(body) };
await db.publish(desired, 'initial');
const writes = [];
const agent = {
    inspect(target, node) { return { key: node, wave: 'controller' }; },
    safe() { return true; },
    apply(action) { writes.push(action.key); }
};
await Promise.all(Object.keys(body.nodes).map(node => { return reconcile(node, db, agent); }));
assert.equal(writes.length, 1);
const [owner] = writes;
const held = await db.read();
assert.equal(held.owner, owner);
assert.equal(held.reports[owner].phase, 'Updating');
const next = { ...body, catalog: { version: 'next' } };
await db.publish({ ...next, revision: hash(next) }, desired.revision);
assert.equal(await db.report(held, owner, { phase: 'Ready' }, true), false);
await reconcile(owner, db, { inspect() { return null; } });
assert.equal((await db.read()).owner, undefined);
process.stdout.write('Fleet Control v1 publication, contention and stale lease fencing passed\n');
