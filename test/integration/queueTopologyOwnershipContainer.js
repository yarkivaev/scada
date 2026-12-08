import assert from 'node:assert/strict';
import amqp from 'amqplib';
import { GenericContainer, Wait } from 'testcontainers';
import amqpSource from '../../src/infrastructure/streams/amqpSource.js';
import segmentPublish from '../../src/infrastructure/deploy/highAvailability/segmentPublish.js';
import reconcileRabbitmq from '../../src/infrastructure/messaging/rabbitmq/reconcile.js';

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
});
