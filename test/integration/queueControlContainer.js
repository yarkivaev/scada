import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { deserialize } from 'node:v8';
import { setTimeout as delay } from 'node:timers/promises';
import autonomousTopology, { topologyConfiguration } from '../../src/application/control/autonomousTopology.js';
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

async function waitForArchiveStats(adapter, name) {
    /* eslint-disable no-await-in-loop -- The management plugin samples queue counters asynchronously after declaration. */
    for (let attempt = 0; attempt < 30; attempt += 1) {
        const { queues } = await adapter.inventory();
        const queue = queues.find((row) => { return row.name === name; });
        if (queue?.consumers === 0 && queue.messages_unacknowledged === 0) { return; }
        await delay(500);
    }
    /* eslint-enable no-await-in-loop */
    assert.fail('Management did not report idle counters for the archive fixture');
}

async function namedArchiveExercise(brokerSettings, channel) {
    const name = 'named.retained';
    const archive = 'named.archive';
    const archiveExchange = 'named.archive.route';
    const sibling = 'named.sibling';
    const archived = Buffer.from([0, 7, 255, 0, 24]);
    const properties = { persistent: true, mandatory: true, messageId: 'named-archive-fixture' };
    await Promise.all([channel.assertQueue(name, { durable: true }), channel.assertQueue(archive, { durable: true }),
        channel.assertQueue(sibling, { durable: true }), channel.assertExchange(archiveExchange, 'direct', { durable: true })]);
    await channel.bindQueue(archive, archiveExchange, archive);
    channel.sendToQueue(name, archived, properties);
    await channel.waitForConfirms();

    const adapter = rabbitmqTopologyAccess(brokerSettings);
    const archiveOperation = { action: 'archive', resource: 'queue', name, archive, archiveExchange };
    await waitForArchiveStats(adapter, archive);
    const guard = async () => { return true; };
    await channel.bindQueue(sibling, archiveExchange, archive);
    await assert.rejects(adapter.apply(archiveOperation, guard), /must route only to the archive queue/u);
    assert.equal((await channel.checkQueue(name)).messageCount, 1);
    assert.equal((await channel.checkQueue(sibling)).messageCount, 0);
    await channel.unbindQueue(sibling, archiveExchange, archive);

    let guards = 0;
    await assert.rejects(adapter.apply(archiveOperation, async () => {
        guards += 1;
        if (guards === 2) { await channel.unbindQueue(archive, archiveExchange, archive); }
        return true;
    }), /Archive queue is unavailable/u);
    assert.equal((await channel.checkQueue(name)).messageCount, 1);
    assert.equal((await channel.checkQueue(archive)).messageCount, 0);

    await channel.bindQueue(archive, archiveExchange, archive);
    assert.equal(await adapter.apply(archiveOperation, guard), true);
    assert.equal((await channel.checkQueue(name)).messageCount, 0);
    const delivery = await channel.get(archive);
    assert.equal(delivery.fields.exchange, archiveExchange);
    const saved = deserialize(delivery.content);
    assert.deepEqual(saved.content, archived);
    assert.equal(saved.properties.messageId, properties.messageId);
    assert.equal(saved.fields.redelivered, true);
    channel.ack(delivery);
}

async function waitFreeze(runtime, accepted) {
    /* eslint-disable no-await-in-loop -- RabbitMQ queue statistics settle asynchronously after the broker command. */
    for (let attempt = 0; attempt < 24; attempt += 1) {
        await runtime.tick();
        const [state] = runtime.health().bindingFreezes ?? [];
        if (state && accepted(state)) { return; }
        await delay(500);
    }
    /* eslint-enable no-await-in-loop */
    assert.fail(`Binding freeze observation did not converge: ${JSON.stringify(runtime.health())}`);
}

async function bindingFreezeExercise(call, brokerSettings, channel) {
    const queue = 'freeze.retained';
    const exchange = 'freeze.measurements';
    const routing_key = 'fixture.#';
    await channel.assertExchange(exchange, 'topic', { durable: true });
    await channel.assertQueue(queue, { durable: true });
    await channel.bindQueue(queue, exchange, routing_key);
    channel.publish(exchange, 'fixture.before', Buffer.from('before'), { persistent: true, mandatory: true });
    await channel.waitForConfirms();

    const prefix = `/integration/queue-control/${randomUUID()}`;
    const desiredKey = `${prefix}-active`;
    const store = queueStore(call, prefix);
    const phases = ['collection', 'recalculation', 'central', 'access'];
    const proofs = Object.fromEntries(phases.map((phase) => { return [phase, { valid: `${phase}_ok`, timestamp: `${phase}_at` }]; }));
    const binding = { source: exchange, destination: queue, destination_type: 'queue', routing_key, arguments: {} };
    const config = topologyConfiguration({ desiredKey, desired: { queues: [], exchanges: [], parameters: [], policies: [], bindings: [] },
        bindingFreezes: [{ queue, bindings: [binding], proofs }] }, prefix, '/');
    await call('/v3/kv/put', { key: Buffer.from(desiredKey).toString('base64'), value: Buffer.from(JSON.stringify(topologyDigest(config))).toString('base64') });
    const initial = await store.read();
    await store.commit(initial.revision, { ...initial.state, mode: 'approval' }, { event: 'test:approval', at: Date.now() });
    const adapter = rabbitmqTopologyAccess(brokerSettings);
    const runtime = autonomousTopology({ store, config, revisionKeys: [], adapter, allowWrites: true,
        clock: Date.now, async continuity() {
            return { collection: true, recalculation: true, central: true, access: true,
                observedAt: Object.fromEntries(phases.map((phase) => { return [phase, Date.now()]; })) };
        } });
    await waitFreeze(runtime, (sample) => { return sample.ready === 1 && sample.namedBindings === 1; });
    const proposal = (await store.read()).state.topologyPlan;
    assert.equal(proposal.action, 'freeze-binding');
    assert.equal(proposal.status, 'proposed');
    await runtime.approve(proposal.id, 'fixture-operator');
    await waitFreeze(runtime, (sample) => { return sample.namedBindings === 0; });
    const settled = (await store.read()).state.topologyPlan;
    assert.equal(settled.status, 'applied');
    assert.equal((await channel.checkQueue(queue)).messageCount, 1);

    channel.sendToQueue(queue, Buffer.from('direct-after-freeze'), { persistent: true, mandatory: true });
    await channel.waitForConfirms();
    await waitFreeze(runtime, (sample) => { return sample.namedBindings === 0 && sample.ready === 2; });
    assert.deepEqual((await store.read()).state.topologyPlan, settled);
    assert.equal((await channel.checkQueue(queue)).messageCount, 2);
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
            const management = { ...credentials, url: `http://${host}:${rabbit.getMappedPort(15672)}`, vhost: '/' };
            await autonomousExercise(call, { ...management, amqpUrl }, channel);
            await bindingFreezeExercise(call, management, channel);
            await namedArchiveExercise({ ...management, amqpUrl }, channel);
        } finally { await connection.close(); }
    } finally { await rabbit.stop(); }
    process.stdout.write('Queue control preserves backlog, verifies delivery, persists approval across restart, and rolls back an exact binding\n');
}
