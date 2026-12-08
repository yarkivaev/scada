import assert from 'node:assert/strict';
import amqp from 'amqplib';
import { GenericContainer, Wait } from 'testcontainers';
import { setTimeout as delay } from 'node:timers/promises';
import { readDeploymentConfig } from '../../src/application/supervisorSink.js';
import alertPipeline from '../../src/infrastructure/ingest/pipelines/alertPipeline.js';
import decisionPipeline from '../../src/infrastructure/ingest/pipelines/decisionPipeline.js';
import stompSource from '../../src/infrastructure/streams/stompSource.js';
import amqpSource from '../../src/infrastructure/streams/amqpSource.js';
import segmentPublish from '../../src/infrastructure/deploy/highAvailability/segmentPublish.js';
import reconcileRabbitmq from '../../src/infrastructure/messaging/rabbitmq/reconcile.js';

async function expectDeliveries(received, expected) {
    /* eslint-disable no-await-in-loop -- Wait for independent STOMP acknowledgements. */
    for (let attempt = 0; attempt < 50 && received.length < expected.length; attempt += 1) {
        await delay(100);
    }
    /* eslint-enable no-await-in-loop */
    assert.deepEqual(received.splice(0).sort(), expected.toSorted());
}

describe('RabbitMQ queue topology ownership', function() {
    this.timeout(120000);

    it('lets the controller provision a queue and fences a publisher from creating queues', async () => {
        const admin = { username: 'topology-owner', password: 'fixture-admin' };
        const rabbit = await new GenericContainer('rabbitmq:3.13-management-alpine')
            .withEnvironment({ RABBITMQ_DEFAULT_USER: admin.username, RABBITMQ_DEFAULT_PASS: admin.password,
                RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS: '+S 2:2 +A 2' })
            .withExposedPorts(5672, 15672)
            .withWaitStrategy(Wait.forLogMessage(/Server startup complete/u))
            .start();
        async function rabbitctl(...args) {
            const command = await rabbit.exec(['rabbitmqctl', ...args]);
            assert.equal(command.exitCode, 0, command.output);
        }
        const queue = 'admitted';
        const address = `${rabbit.getHost()}:${rabbit.getMappedPort(5672)}`;
        const url = `amqp://publisher:fixture-publisher@${address}`;
        const publisher = segmentPublish(url, queue, { predeclared: true });
        const values = [];
        let accepted;
        const didAccept = new Promise((resolve) => { accepted = resolve; });
        const consumer = amqpSource(url, queue, {
            accept(delivery) { values.push(JSON.parse(delivery.content.toString())); accepted(); }
        }, { predeclared: true });
        try {
            await rabbitctl('add_user', 'publisher', 'fixture-publisher');
            await rabbitctl('set_permissions', '-p', '/', 'publisher', '(?!)', '^amq[.]default$', '^admitted$');
            const owner = { ...admin, base: `http://${rabbit.getHost()}:${rabbit.getMappedPort(15672)}`, vhost: '/' };
            const desired = { exchanges: [], queues: [{ name: queue, durable: true, auto_delete: false }], bindings: [], parameters: [] };
            await publisher.start();
            await assert.rejects(publisher.write({ segment: 1 }), { code: 'AMQP_UNROUTABLE' });
            assert.equal(await reconcileRabbitmq(desired, owner), 1);
            assert.equal(await reconcileRabbitmq(desired, owner), 0);
            await publisher.write({ segment: 2 });

            const connection = await amqp.connect(url);
            try {
                const channel = await connection.createChannel();
                channel.on('error', () => {});
                await assert.rejects(channel.assertQueue('unauthorized'), { code: 403 });
            } finally { await connection.close(); }

            await consumer.start();
            const bounded = new Promise((resolve, reject) => {
                setTimeout(() => { reject(new Error('Consumer did not accept the admitted segment')); }, 5000).unref();
            });
            await Promise.race([didAccept, bounded]);
            await consumer.stop();
            assert.deepEqual(values, [{ segment: 2 }]);
        } finally {
            await consumer.stop();
            await publisher.stop();
            await rabbit.stop();
        }
    });

    it('recovers three STOMP subscriptions using queues provisioned by the topology owner', async () => {
        const admin = { username: 'topology-owner', password: 'fixture-admin' };
        const rabbit = await new GenericContainer('rabbitmq:3.13-management-alpine')
            .withEnvironment({ RABBITMQ_DEFAULT_USER: admin.username, RABBITMQ_DEFAULT_PASS: admin.password,
                RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS: '+S 2:2 +A 2' })
            .withCommand(['sh', '-c', 'rabbitmq-plugins enable --offline rabbitmq_stomp && rabbitmq-server'])
            .withExposedPorts(5672, 61613, 15672)
            .withWaitStrategy(Wait.forLogMessage(/Server startup complete/u))
            .start();
        const queues = ['segments', 'decisions', 'alerts'];
        const exchanges = queues.map((name) => {return { name: `input.${name}`, type: 'topic', durable: true }});
        const owner = { ...admin, base: `http://${rabbit.getHost()}:${rabbit.getMappedPort(15672)}`, vhost: '/' };
        const desired = { exchanges, queues: queues.map((name) => {return { name, durable: true, auto_delete: false }}),
            bindings: queues.map((name) => {return { source: `input.${name}`, destination: name, destination_type: 'queue', routing_key: '#' }}),
            parameters: [] };
        const { pipeline } = readDeploymentConfig({
            STOMP_PREDECLARED_TOPOLOGY: 'true', STOMP_LOGIN: 'worker', STOMP_PASSCODE: 'fixture-worker',
            SEGMENTS_STOMP_DESTINATION: '/amq/queue/segments',
            DECISIONS_STOMP_DESTINATION: '/amq/queue/decisions', ALERTS_STOMP_DESTINATION: '/amq/queue/alerts'
        });
        const stomp = `stomp://${rabbit.getHost()}:${rabbit.getMappedPort(61613)}`;
        const received = [];
        const pool = { async query(sql, values) {
            if (sql.includes('INSERT INTO user_decisions')) { received.push(`decisions:${values[0]}`); }
            if (sql.includes('INSERT INTO alerts')) { received.push(`alerts:${values[2]}`); }
            return { rows: [] };
        }, async end() {} };
        let connection;
        try {
            const user = await rabbit.exec(['rabbitmqctl', 'add_user', 'worker', 'fixture-worker']);
            assert.equal(user.exitCode, 0, user.output);
            const permissions = await rabbit.exec(['rabbitmqctl', 'set_permissions', '-p', '/', 'worker',
                '(?!)', '(?!)', '^(segments|decisions|alerts)$']);
            assert.equal(permissions.exitCode, 0, permissions.output);
            assert.equal(await reconcileRabbitmq(desired, owner), 9);
            assert.equal(await reconcileRabbitmq(desired, owner), 0);
            connection = await amqp.connect({ hostname: rabbit.getHost(), port: rabbit.getMappedPort(5672), ...admin });
            const publisher = await connection.createConfirmChannel();
            const messages = [{}, { user: 'operator', start: 1700000000 },
                { name: 'test-alert', status: 'pending', start: 1700000000000 }];
            async function consumeOnce(machine) {
                const consumers = [
                    stompSource(stomp, pipeline.segmentsDestination, { accept({ payload }) { received.push(`segments:${JSON.parse(payload).machine}`); } }, pipeline),
                    decisionPipeline(stomp, pool, pipeline), alertPipeline(stomp, pool, pipeline)
                ];
                try {
                    await Promise.all(consumers.map((consumer) => {return consumer.start()}));
                    messages.forEach((message, index) => {
                        publisher.publish(exchanges[index].name, 'fixture', Buffer.from(JSON.stringify({ ...message, machine })), { persistent: true });
                    });
                    await publisher.waitForConfirms();
                    await expectDeliveries(received, queues.map((queue) => { return `${queue}:${machine}`; }));
                } finally {
                    await Promise.all(consumers.map((consumer) => {return consumer.stop()}));
                }
            }
            await consumeOnce('fixture-first');
            await consumeOnce('fixture-second');
            assert.equal(await reconcileRabbitmq(desired, owner), 0);
        } finally {
            await connection?.close();
            await rabbit.stop();
        }
    });
});
