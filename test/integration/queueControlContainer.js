import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { deserialize } from 'node:v8';
import { setTimeout as delay } from 'node:timers/promises';
import autonomousTopology from '../../src/application/control/autonomousTopology.js';
import { topologyDigest } from '../../src/application/control/topologyLifecycle.js';
import rabbitmqTopologyAccess from '../../src/infrastructure/management/rabbitmqTopologyAccess.js';
import amqp from 'amqplib';
import { GenericContainer, Wait } from 'testcontainers';
import queueOperations from '../../src/application/control/queueOperations.js';
import queueStore from '../../src/application/control/queueStore.js';
import rabbitmqQueueAccess from '../../src/infrastructure/management/rabbitmqQueueAccess.js';

const credentials = { username: 'fixture', password: 'fixture-only' };

async function topology(channel) {
    await channel.assertExchange('measurements', 'topic', { durable: true });
    await channel.assertQueue('working', { durable: true });
    await channel.assertQueue('retained', { durable: true });
    await channel.bindQueue('working', 'measurements', 'line.#');
    await channel.bindQueue('retained', 'measurements', 'line.#');
}

async function deliver(channel, event) {
    channel.publish('measurements', 'line.temperature', Buffer.from(event), { persistent: true, mandatory: true });
    await channel.waitForConfirms();
    const message = await channel.get('working');
    assert.equal(message.content.toString(), event);
    channel.ack(message);
}

function operation(store, broker, clock, leaseKey) {
    const binding = { source: 'measurements', queue: 'retained', key: 'line.#' };
    const replacement = { ...binding, queue: 'working' };
    return queueOperations({
        store, node: 'fixture-edge', now() { return clock.now; },
        rules: [{ id: 'retire-copy', binding, replacement }],
        async observe() {
            const [snapshot, witness] = await Promise.all([broker.sample(), store.witness([leaseKey])]);
            return { ...snapshot, at: clock.now, revision: witness[leaseKey], witness, quorum: true,
                health: [{ queue: 'retained', reason: 'no-consumer', confirmed: true }, { queue: 'working', state: 'healthy' }],
                continuity: { collection: true, recalculation: true, central: true,
                    observedAt: { collection: clock.lastDelivery, recalculation: clock.lastDelivery, central: clock.lastDelivery } } };
        },
        detach: broker.detach,
        attach: broker.attach
    });
}

async function exercise(call, broker, channel) {
    const prefix = `/integration/queue-control/${randomUUID()}`;
    const clock = { now: Date.now(), lastDelivery: 0 };
    const store = queueStore(call, prefix);
    const leaseKey = `${prefix}/fixture-assignment`;
    await call('/v3/kv/put', { key: Buffer.from(leaseKey).toString('base64'), value: Buffer.from('1').toString('base64') });
    const before = operation(store, broker, clock, leaseKey);
    await deliver(channel, 'before');
    clock.lastDelivery = clock.now;
    const [plan] = await before.tick();
    assert.equal((await channel.checkQueue('retained')).messageCount, 1);
    await before.mode('approval', 'fixture-administrator');
    await before.approve(plan.id, 'fixture-operator');
    const restarted = operation(queueStore(call, prefix), broker, clock, leaseKey);
    clock.now += 10;
    await restarted.tick();
    assert.equal((await restarted.status(plan.id)).status, 'verifying');
    await deliver(channel, 'after');
    clock.now += 10;
    clock.lastDelivery = clock.now;
    await restarted.tick();
    assert.equal((await restarted.status(plan.id)).status, 'applied');
    assert.equal((await channel.checkQueue('retained')).messageCount, 1);
    const rollback = await restarted.rollback(plan.id, 'fixture-operator');
    assert.equal(rollback.action, 'attach');
    await restarted.approve(rollback.id, 'fixture-operator');
    clock.now += 10;
    await restarted.tick();
    assert.equal((await restarted.status(rollback.id)).status, 'verifying');
    await deliver(channel, 'restored');
    clock.now += 10;
    clock.lastDelivery = clock.now;
    await restarted.tick();
    assert.equal((await restarted.status(rollback.id)).status, 'applied');
    assert.equal((await channel.checkQueue('retained')).messageCount, 2);
    await restarted.mode('observe', 'fixture-administrator');
    assert.equal((await restarted.status()).mode, 'observe');
    const audit = await store.audit();
    assert.equal(audit.entries.find(({ event }) => { return event === 'approved'; }).actor, 'fixture-operator');
}

async function autonomousExercise(call, brokerSettings, channel) {
    const prefix = `/integration/queue-control/${randomUUID()}`;
    const desiredKey = `${prefix}-active`;
    const retired = 'retained';
    const archive = 'retained.archive';
    const replacement = { source: 'measurements', destination: 'working', destination_type: 'queue', routing_key: 'line.#', arguments: {} };
    const config = { desiredKey, desired: { queues: [], exchanges: [], parameters: [], policies: [], bindings: [replacement] },
        retirements: [{ queue: retired, archive, isolated: true, exclusiveQueueAccess: true, replacements: [replacement] }] };
    const adapter = rabbitmqTopologyAccess(brokerSettings);
    const store = queueStore(call, prefix);
    const options = { store, config, revisionKeys: [], adapter, allowWrites: true, clock: Date.now };
    const putRevision = (digest) => { return call('/v3/kv/put', { key: Buffer.from(desiredKey).toString('base64'),
        value: Buffer.from(JSON.stringify(digest)).toString('base64') }); };
    await putRevision('different-deployment');
    await autonomousTopology(options).tick();
    assert.equal((await channel.checkQueue(retired)).messageCount, 2);
    await putRevision(topologyDigest(config));
    /* eslint-disable no-await-in-loop -- Each stage must survive a controller restart before the next. */
    for (let step = 0; step < 25; step += 1) {
        await autonomousTopology(options).tick();
        const current = await store.read();
        assert.notEqual(current.state.topologyPlan?.status, 'uncertain', JSON.stringify(current.state.topologyPlan));
        if (current.state.topologyPlan?.action === 'delete-empty' && current.state.topologyPlan?.status === 'applied') { break; }
        await delay(800);
    }
    /* eslint-enable no-await-in-loop */
    const { queues } = await adapter.inventory();
    assert.ok(!queues.some(({ name }) => { return name === retired; }));
    assert.equal((await channel.checkQueue(archive)).messageCount, 2);
    const first = await channel.get(archive);
    const second = await channel.get(archive);
    assert.deepEqual([first, second].map(({ content }) => {
        const row = deserialize(content);
        assert.equal(row.fields.routingKey, 'line.temperature');
        return row.content.toString();
    }), ['before', 'restored']);
    channel.ack(first);
    channel.ack(second);
    await deliver(channel, 'still-live');
}

export default async function queueControlContainer(call) {
    const rabbit = await new GenericContainer('rabbitmq:3.13-management-alpine')
        .withEnvironment({ RABBITMQ_DEFAULT_USER: credentials.username, RABBITMQ_DEFAULT_PASS: credentials.password })
        .withExposedPorts(5672, 15672).withWaitStrategy(Wait.forLogMessage(/Server startup complete/u)).start();
    try {
        const host = rabbit.getHost();
        const connection = await amqp.connect({ hostname: host, port: rabbit.getMappedPort(5672), ...credentials });
        try {
            const channel = await connection.createConfirmChannel();
            await topology(channel);
            const broker = rabbitmqQueueAccess({ ...credentials, url: `http://${host}:${rabbit.getMappedPort(15672)}`,
                node: 'fixture-edge', vhost: '/', shovels: false });
            await exercise(call, broker, channel);
            const amqpUrl = `amqp://${credentials.username}:${credentials.password}@${host}:${rabbit.getMappedPort(5672)}`;
            await autonomousExercise(call, { ...credentials, url: `http://${host}:${rabbit.getMappedPort(15672)}`, vhost: '/', amqpUrl }, channel);
        } finally { await connection.close(); }
    } finally { await rabbit.stop(); }
    process.stdout.write('Queue control preserves backlog, verifies delivery, persists approval across restart, and rolls back an exact binding\n');
}
