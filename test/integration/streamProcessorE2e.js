import assert from 'node:assert/strict';
import amqp from 'amqplib';
import { controlClient } from '../../src/application/control/index.js';
import { createStreamProcessor, openProcessingCheckpoint } from '../../src/application/streamProcessing/index.js';

const targetId = 'kiln/alarms';
const task = { processorId: 'kiln-alarms', source: 'fixture-input', runId: 'live' };
const input = 'processing.fixture.readings';
const output = 'processing.fixture.results';
const key = Buffer.from('/processing-fixture/assignment').toString('base64');
const controlCall = controlClient({ endpoints: [process.env.EDGE_CHECKPOINT_CONTROL_TEST_URL] });
const stateCall = controlClient({ endpoints: [process.env.ETCD_TEST_URL] });
const store = await openProcessingCheckpoint({ controlCall, stateCall, controlKey: '/processing-fixture/assignment',
    async assigned({ targetId: requested, generation }) {
        const { kvs } = await controlCall('/v3/kv/range', { key });
        return requested === targetId && kvs[0] && Number(Buffer.from(kvs[0].value, 'base64')) === generation;
    } });

async function assign(generation) {
    await controlCall('/v3/kv/put', { key, value: Buffer.from(String(generation)).toString('base64') });
}

function worker(channel, generation, uncertain = false) {
    return createStreamProcessor({
        store, identity: { targetId, task, generation, sessionId: `worker-${generation}` },
        version: 'fixture/1', initialState: { count: 0 },
        process(state, data) {
            const count = state.count + data.value;
            return { state: { count }, outputs: [{ count }] };
        },
        async publish(result) {
            channel.sendToQueue(output, Buffer.from(JSON.stringify(result)), { messageId: result.outputId, persistent: true });
            await channel.waitForConfirms();
            if (uncertain) { throw new Error('lost publication response'); }
        }
    });
}

const broker = await amqp.connect(process.env.SEGMENT_STATE_TEST_AMQP_URL);
const firstChannel = await broker.createConfirmChannel();
try {
    await firstChannel.assertQueue(input, { durable: true });
    await firstChannel.assertQueue(output, { durable: true });
    await assign(1);
    const first = worker(firstChannel, 1, true);
    await first.start();
    await assert.rejects(store.claim({ targetId, task: { ...task, runId: 'overlapping-history' }, generation: 1,
        sessionId: 'other-run', checkpoint: { revision: 0 } }), { code: 'STALE_OWNERSHIP' });
    firstChannel.sendToQueue(input, Buffer.from(JSON.stringify({ id: 'reading-1', value: 3 })), { persistent: true });
    await firstChannel.waitForConfirms();
    const delivery = await firstChannel.get(input);
    assert.ok(delivery);
    await assert.rejects(first.accept(JSON.parse(delivery.content)), /lost publication response/u);
    // Closing the channel returns the delivery to RabbitMQ without ACK.
    await firstChannel.close();

    const secondChannel = await broker.createConfirmChannel();
    await assign(2);
    const second = worker(secondChannel, 2);
    await second.start();
    const replay = await secondChannel.get(input);
    assert.ok(replay?.fields.redelivered);
    await second.accept(JSON.parse(replay.content));
    secondChannel.ack(replay);
    await assert.rejects(first.accept({ id: 'stale-write', value: 1 }), { code: 'STALE_OWNERSHIP' });

    const original = await secondChannel.get(output, { noAck: true });
    const repeated = await secondChannel.get(output, { noAck: true });
    assert.ok(original && repeated);
    assert.equal(original.properties.messageId, repeated.properties.messageId);
    assert.deepEqual(JSON.parse(repeated.content).value, { count: 3 });
    assert.equal(await secondChannel.get(output, { noAck: true }), false);
    const head = await store.load({ targetId, task, generation: 2, sessionId: 'worker-2' });
    assert.equal(head.checkpoint.position, 1);
    assert.deepEqual(head.checkpoint.pendingOutputs, []);
    await second.stop();
} finally {
    await broker.close();
}

process.stdout.write('Independent processing target recovered its checkpoint and redelivered the same durable output ID\n');
