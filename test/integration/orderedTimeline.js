import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import controlClient from '../../src/application/control/controlClient.js';
import amqp from 'amqplib';
import Database from 'better-sqlite3';
import { canonicalTimelineRead, confirmPrefix, orderedLeases, orderedStream, orderedWrite, prepareChange, restorePages, segmentReplica } from '../../src/application/segmentState/index.js';

const targetId = 'machine/phase';
const stream = `timeline-${randomUUID()}`;
const trusted = new Map();
function signer(role) {
    const { privateKey, publicKey } = generateKeyPairSync('ed25519');
    trusted.set(role, { publicKey, targets: [targetId], role });
    return { id: role, privateKey };
}
const migration = signer('migration');
const controller = signer('controller');
const worker = signer('worker');
const validator = signer('validator');
const operator = signer('operator');
const reader = signer('reader');
const owner = { worker: 'A', epoch: 1, lease: '111', revision: '1' };
const next = { worker: 'B', epoch: 2, lease: '222', revision: '2' };
const url = process.env.SEGMENT_STATE_TEST_AMQP_URL;
const connections = [];
const failures = [];
let finished = false;

async function start(streamName = stream) {
    const connection = await amqp.connect(url);
    connections.push(connection);
    const channel = await connection.createChannel();
    await channel.assertQueue(streamName, { durable: true, arguments: { 'x-queue-type': 'stream' } });
    const replica = segmentReplica(new Database(':memory:'), streamName);
    const session = await orderedStream({ connection, stream: streamName, reader, trusted, replica,
        changed() {}, failed(error) { if (!finished) { failures.push(error); } } });
    return { replica, session };
}
async function restore(replica) {
    const records = [];
    for (const position of [1, 2, 3]) {
        const event = replica.readChange(targetId, position);
        records.push(['event', position, event], ['receipt', event.commandId, replica.readReceipt(targetId, event.commandId)]);
    }
    const { segments, markup } = replica.timelineSnapshot(targetId, { from: 1, to: 40 });
    for (const row of segments) { records.push(['segment', row.segmentId, row]); }
    for (const mark of markup) { records.push(['annotation', mark.annotationId, mark]); }
    const { pages, publish } = restorePages(targetId, records, replica.readTarget(targetId));
    const copy = await start(`${stream}-restored`);
    assert.equal((await copy.session.submit(worker, { ...pages[0], id: 'unauthorized' })).result, 'FORBIDDEN');
    assert.equal((await copy.session.submit(migration, pages[0])).result, 'RESTORED');
    assert.equal((await copy.session.submit(migration, { ...publish, digest: 'wrong' })).result, 'INVALID_SNAPSHOT');
    assert.equal((await copy.session.submit(migration, publish)).result, 'PUBLISHED');
    assert.deepEqual(copy.replica.readTarget(targetId), replica.readTarget(targetId));
    assert.deepEqual(copy.replica.timelineSnapshot(targetId, { from: 1, to: 40 }), replica.timelineSnapshot(targetId, { from: 1, to: 40 }));
}

async function exercise({ replica, session }) {
    async function send(key, data, expected) {
        const result = await session.submit(key, { ...data, targetId });
        assert.equal(result.result, expected);
    }
    const id = randomUUID();
    const imported = await prepareChange(replica, { targetId, commandId: 'boot', expectedRevision: 0,
        segments: [{ importId: id, start: 1, end: null, state: 'off' }] }, 'migration');
    await send(migration, { type: 'import', change: imported }, 'ACCEPTED');
    await send(migration, { type: 'publish' }, 'PUBLISHED');
    await send(controller, { type: 'grant', next: owner }, 'GRANTED');
    const change = await prepareChange(replica, { targetId, commandId: 'step', expectedRevision: 1,
        segments: [{ segmentId: id, expectedRevision: 1, start: 1, end: 20, state: 'off' },
            { start: 20, end: null, state: 'on' }], checkpoint: { input: 42 } }, 'worker');
    await send(worker, { type: 'propose', change, owner }, 'PENDING');
    const stale = await confirmPrefix(replica.current(targetId), () => { return owner; });
    await send(controller, { type: 'transfer', owner, next }, 'GRANTED');
    await send(validator, stale, 'FENCED');
    await send(worker, { type: 'propose', change, owner: next }, 'PENDING');
    await send(validator, await confirmPrefix(replica.current(targetId), () => { return next; }), 'CONFIRMED');
    const edit = { targetId, commandId: 'label', expectedRevision: 2,
        markup: [{ segmentId: id, expectedSegmentRevision: 2, start: 1, end: 20, value: 'repair' }] };
    const write = orderedWrite({ replica, session, signer: operator, role: 'operator' });
    const receipt = await write(edit);
    assert.deepEqual(await write(edit), receipt);
    assert.equal(receipt.position, 3);
    await send(controller, { type: 'revoke', owner: next }, 'REVOKED');
    await send(worker, { type: 'propose', change, owner: next }, 'FENCED');
    const rebuilt = await start();
    await rebuilt.session.barrier(targetId);
    const read = canonicalTimelineRead({ archive: rebuilt.replica, targetId });
    const rows = await read.list({ from: 10, to: 30 });
    assert.deepEqual(rows.map(row => { return row.name; }), ['off','on']);
    assert.deepEqual(rows[0].tags, ['repair']);
    assert.equal(rows[0].segmentId, id);
    assert.equal(rebuilt.replica.current(targetId).owner, null);
    assert.deepEqual(rebuilt.replica.readTarget(targetId).checkpoint, { input: 42 });
    assert.deepEqual(rebuilt.replica.readReceipt(targetId,'step'), replica.readReceipt(targetId,'step'));
    await restore(rebuilt.replica);
    assert.deepEqual(failures, []);
}
try {
    const call = controlClient({ endpoints: [process.env.ETCD_TEST_URL] });
    const { header } = await call('/v3/kv/range', { key: 'YQ==' });
    const leases = orderedLeases({ call, clusterId: header.cluster_id, targets: [targetId], prefix: '/test/assignments' });
    const claim = await leases.claim(targetId, 'a');
    assert.deepEqual(await leases.renew(targetId, 'a'), claim);
    await assert.rejects(leases.claim(targetId, 'b'), { code: 'STALE_OWNERSHIP' });
    assert.equal((await leases.release(targetId, 'a')).released, true);
    assert.equal((await leases.lookup([targetId])).get(targetId), null);
    await exercise(await start());
    process.stdout.write('Ordered journal transfer, revoke, checkpoint, markup and replay passed\n');
} finally {
    finished = true;
    await Promise.all(connections.map(connection => { return connection.close(); }));
}
