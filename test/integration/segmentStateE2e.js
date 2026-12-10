import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import amqplib from 'amqplib';
import pg from 'pg';
import { controlClient } from '../../src/application/control/index.js';
import { etcdSegmentStore, segmentArchiveAmqp, segmentAuthority, segmentJournalAmqp, segmentStateArchive } from '../../src/application/segmentState/index.js';

const url = process.env.SEGMENT_STATE_TEST_AMQP_URL;
const root = `segments-${randomUUID()}`;
const targetId = 'kiln/phase';
const pool = new pg.Pool({ connectionTimeoutMillis: 5000 });
const call = controlClient({ endpoints: [process.env.ETCD_TEST_URL] });
const store = etcdSegmentStore(call, { prefix: `/${root}`, ttl: 120 });
const authority = segmentAuthority(store);
const archive = segmentStateArchive(pool);
const sender = segmentJournalAmqp({ url, exchange: root, routingKey: targetId, store });
const receiver = segmentArchiveAmqp({ url, queue: root, targetIds: [targetId], archive,
    quarantine(record) { assert.fail(`Unexpected archive rejection: ${record.code}`); } });
const broker = await amqplib.connect(url);

try {
    const channel = await broker.createChannel();
    await channel.assertExchange(root, 'direct', { durable: true });
    await channel.assertQueue(root, { durable: true });
    await channel.bindQueue(root, root, targetId);
    await channel.close();

    const writer = await store.claimTarget(targetId);
    const markup = await store.claimMarkup();
    const creation = { targetId, commandId: 'open', expectedRevision: 0,
        segments: [{ start: 1000, end: null, state: 'off' }] };
    const { segmentIds: [segmentId] } = await authority.commit(creation, { writer });
    await authority.commit({ targetId, commandId: 'reason', expectedRevision: 1,
        markup: [{ segmentId, expectedSegmentRevision: 1, start: 1050, end: 1100, value: 'maintenance' }] }, { writer, markup });
    await store.release(writer);
    const successor = await store.claimTarget(targetId);
    const correction = { targetId, commandId: 'closed', expectedRevision: 2,
        segments: [{ segmentId, expectedRevision: 1, start: 500, end: 2500, state: 'off' }] };
    await authority.commit(correction, { writer: successor });
    assert.equal((await authority.commit(correction, { writer: successor })).segmentIds[0], segmentId);

    const publisher = await broker.createConfirmChannel();
    const late = await authority.readChange(targetId, 3);
    publisher.publish(root, targetId, Buffer.from(JSON.stringify(late)), { persistent: true });
    await publisher.waitForConfirms();
    await publisher.close();

    await receiver.start();
    await sender.start();
    assert.equal(await sender.drain(targetId), 3);
    for (let attempt = 0; attempt < 50; attempt += 1) {
        // The consumer writes to PostgreSQL independently of the publisher confirmation.
        // eslint-disable-next-line no-await-in-loop
        if (await archive.position(targetId) === 3) { break; }
        // eslint-disable-next-line no-await-in-loop
        await pause(100);
    }
    assert.equal(await archive.position(targetId), 3);
    assert.equal((await archive.readSegment(targetId, segmentId)).start, 500);
    const { rows } = await pool.query('SELECT document FROM segment_state_archive_markup WHERE target_id=$1', [targetId]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].document.segmentId, segmentId);
    assert.equal(rows[0].document.value, 'maintenance');
    process.stdout.write('canonical segment creation, markup, failover, duplicate/out-of-order delivery and stable archive ID passed\n');
} finally {
    try { await Promise.all([sender.stop(), receiver.stop()]); }
    finally { await Promise.all([broker.close(), pool.end()]); }
}
