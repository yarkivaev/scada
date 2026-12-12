import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { closeSync, existsSync, fsyncSync, mkdtempSync, openSync, readFileSync, rmSync, writeSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import amqp from 'amqplib';
import { controlClient } from '../../src/application/control/index.js';
import { etcdSegmentStore, segmentAuthority } from '../../src/application/segmentState/index.js';
import rabbitStreamReplay from '../../src/infrastructure/streams/rabbitStreamReplay.js';

const crashExit = 77;
const targetId = 'kiln/phase';

function journal(path) {
    return existsSync(path) ? readFileSync(path, 'utf8').trim().split('\n').filter(Boolean).map(line => {return JSON.parse(line)}) : [];
}

function append(path, record) {
    const file = openSync(path, 'a', 0o600);
    try {
        writeSync(file, `${JSON.stringify(record)  }\n`);
        fsyncSync(file);
    } finally { closeSync(file); }
}

async function worker(settings) {
    const { source, after, finish, path, crashOn } = settings;
    const known = new Set(journal(path).map(row => {return row.eventId}));
    const end = await rabbitStreamReplay(source, {
        after, signal: AbortSignal.timeout(15000),
        apply({ offset, eventId, body, incarnation }) {
            if (!known.has(eventId)) {
                append(path, { ...JSON.parse(body), eventId, offset, incarnation });
                known.add(eventId);
            }
            if (eventId === crashOn) { process.exit(crashExit); }
            return eventId === finish;
        }
    });
    const { offset, eventId, incarnation } = end;
    process.send({ offset, eventId, incarnation });
}

async function execute(settings, status = 0) {
    const child = spawn(process.execPath, [new URL(import.meta.url).pathname, '--fixture-worker'], {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc']
    });
    let cursor;
    child.on('message', value => { cursor = value; });
    child.send(settings);
    assert.deepEqual(await once(child, 'exit'), [status, null]);
    return cursor;
}

function inputSource(url, name, directory) {
    const incarnation = randomUUID();
    return { url, stream: `fixture-kiln-${name}-${incarnation}`, incarnation, name, path: join(directory, `${name  }.ndjson`) };
}

async function confirm(channel, queue, eventId, payload) {
    channel.sendToQueue(queue, Buffer.from(JSON.stringify(payload)), { persistent: true, messageId: eventId });
    await channel.waitForConfirms();
}

async function confirmThenLoseAck(broker, channel, replay) {
    const queue = await channel.assertQueue('', { exclusive: true });
    const pending = { type: 'observation', time: 1000, value: 1 };
    await confirm(channel, queue.queue, 'north-on', pending);
    const original = await broker.createChannel();
    const delivery = await original.get(queue.queue, { noAck: false });
    assert.ok(delivery);
    await confirm(channel, replay.stream, delivery.properties.messageId, JSON.parse(delivery.content));
    // Publication was durable; the original delivery was never acknowledged.
    await original.close();
    const successor = await broker.createChannel();
    const repeated = await successor.get(queue.queue, { noAck: false });
    assert.equal(repeated.fields.redelivered, true);
    await confirm(channel, replay.stream, repeated.properties.messageId, JSON.parse(repeated.content));
    successor.ack(repeated);
    await successor.close();
}

function recovery(sources, cursors, generation, watermark) {
    return {
        kind: 'rabbitmq-stream-recovery-v1', generation, rulesVersion: 'fixture-v1', warmupStart: 1000, watermark,
        sources: sources.map((input, index) => {return {
            sourceId: input.name, incarnation: input.incarnation, replayOffset: '0',
            nextOffset: String(BigInt(cursors[index].offset) + 1n)
        }})
    };
}

async function run() {
    const directory = mkdtempSync(join(tmpdir(), 'scada-stream-fixture-'));
    const brokers = await Promise.all([process.env.SEGMENT_STATE_TEST_AMQP_URL, process.env.STREAM_REPLAY_SECOND_AMQP_URL].map(url => {return amqp.connect(url)}));
    const store = etcdSegmentStore(controlClient({ endpoints: [process.env.ETCD_TEST_URL] }), { prefix: `/stream-replay-${  randomUUID()}`, ttl: 120 });
    const authority = segmentAuthority(store);
    const [north, south, kiosk] = [
        inputSource(process.env.SEGMENT_STATE_TEST_AMQP_URL, 'north', directory),
        inputSource(process.env.STREAM_REPLAY_SECOND_AMQP_URL, 'south', directory),
        inputSource(process.env.SEGMENT_STATE_TEST_AMQP_URL, 'kiosk', directory)
    ];
    const sources = [north, south, kiosk];
    const writer = await store.claimTarget(targetId);
    const markup = await store.claimMarkup();
    let successor;
    try {
        const [home, alternate] = await Promise.all(brokers.map(broker => {return broker.createConfirmChannel()}));
        const channels = [home, alternate, home];
        await Promise.all(sources.map((input, index) => {return channels[index].assertQueue(input.stream, {
            durable: true, arguments: { 'x-queue-type': 'stream', 'x-initial-cluster-size': 1 }
        })}));
        await confirmThenLoseAck(brokers[0], home, north);
        await confirm(alternate, south.stream, 'south-on', { type: 'observation', time: 1000, value: 1 });
        await Promise.all(sources.map((input, index) => {return confirm(channels[index], input.stream, `first-${  input.name}`, { type: 'watermark' })}));
        const read = (input, finish, extra = {}, status = 0) => {return execute({
            source: input, path: input.path, finish: `${finish  }-${  input.name}`, ...extra
        }, status)};
        const first = await Promise.all(sources.map(input => {return read(input, 'first')}));
        assert.equal(BigInt(first[0].offset), 2n);
        assert.equal(journal(north.path).filter(row => {return row.eventId === 'north-on'}).length, 1);
        assert.equal(journal(south.path).filter(row => {return row.eventId === 'south-on'}).length, 1);
        const firstRecovery = recovery(sources, first, 1, 1500);
        const created = await authority.commit({ targetId, commandId: 'snapshot-open', expectedRevision: 0,
            segments: [{ start: 1000, end: null, state: 'on' }], checkpoint: firstRecovery }, { writer });
        const [segmentId] = created.segmentIds;

        await confirm(home, north.stream, 'north-off', { type: 'observation', time: 2500, value: 0 });
        await confirm(alternate, south.stream, 'late-sample', { type: 'observation', time: 900, value: 1 });
        await confirm(home, kiosk.stream, 'operator-decision', { type: 'markup', segmentId, reason: 'maintenance', operatorId: 'fixture-operator' });
        await Promise.all(sources.map((input, index) => {return confirm(channels[index], input.stream, `second-${  input.name}`, { type: 'watermark' })}));
        await read(north, 'second', { after: first[0], crashOn: 'north-off' }, crashExit);
        assert.equal(journal(north.path).filter(row => {return row.eventId === 'north-off'}).length, 1);
        assert.deepEqual((await authority.readTarget(targetId)).checkpoint, firstRecovery);
        await store.release(writer);
        successor = await store.claimTarget(targetId);
        await assert.rejects(authority.commit({ targetId, commandId: 'stale-owner', expectedRevision: 1,
            checkpoint: firstRecovery }, { writer }), { code: 'CONFLICT' });

        const saved = await authority.readTarget(targetId);
        const second = await Promise.all(sources.map((input, index) => {
            assert.equal(String(BigInt(first[index].offset) + 1n), saved.checkpoint.sources[index].nextOffset);
            return read(input, 'second', { after: first[index] });
        }));
        const [stop] = journal(north.path).filter(row => {return row.eventId === 'north-off'});
        assert.equal(journal(north.path).filter(row => {return row.eventId === 'north-off'}).length, 1);
        const late = journal(south.path).find(row => {return row.eventId === 'late-sample'});
        assert.ok(late.time < saved.checkpoint.warmupStart);
        const decision = journal(kiosk.path).find(row => {return row.eventId === 'operator-decision'});
        assert.equal(decision.segmentId, segmentId);
        const closed = await authority.commit({ targetId, commandId: 'snapshot-close', expectedRevision: 1,
            segments: [{ segmentId, expectedRevision: 1, start: 1000, end: stop.time, state: 'on' }] }, { writer: successor });
        assert.deepEqual(closed.segmentIds, [segmentId]);
        const secondRecovery = recovery(sources, second, 2, 2500);
        const note = { targetId, commandId: decision.eventId, expectedRevision: 2, checkpoint: secondRecovery,
            markup: [{ segmentId, expectedSegmentRevision: 2, start: 1000, end: stop.time, value: decision.reason,
                data: { operatorId: decision.operatorId } }] };
        const applied = await authority.commit(note, { writer: successor, markup });
        assert.deepEqual(await authority.commit(note, { writer: successor, markup }), applied);
        assert.deepEqual((await authority.readTarget(targetId)).checkpoint, secondRecovery);
        assert.equal((await authority.readChange(targetId, 3)).markup[0].value, 'maintenance');
        assert.equal((await authority.readChange(targetId, 3)).markup[0].data.operatorId, 'fixture-operator');

        await assert.rejects(rabbitStreamReplay(north, {
            after: { ...first[0], eventId: 'different-anchor' }, signal: AbortSignal.timeout(5000),
            apply() { assert.fail('Unexpected delivery after an invalid replay anchor'); }
        }), { code: 'STREAM_ANCHOR_LOST' });
        process.stdout.write('Three RabbitMQ Streams: confirm before source ACK, durable replay after process exit, stable segment and markup, late input retained\n');
    } finally {
        if (successor) { await store.release(successor); }
        await Promise.all(brokers.map(broker => {return broker.close()}));
        rmSync(directory, { recursive: true, force: true });
    }
}

if (process.argv[2] === '--fixture-worker') {
    await worker((await once(process, 'message'))[0]);
    process.disconnect();
} else {
    await run();
}
