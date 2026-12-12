import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import { GenericContainer, Wait } from 'testcontainers';
import amqp from 'amqplib';
import amqpSource from '../../src/infrastructure/streams/amqpSource.js';
import segmentPublish from '../../src/infrastructure/deploy/highAvailability/segmentPublish.js';
import { segmentCollector } from '../../src/infrastructure/deploy/highAvailability/historyReceiver.js';

async function until(probe) {
    const end = Date.now() + 15000;
    // eslint-disable-next-line no-await-in-loop -- Poll the broker until the bounded deadline.
    while (!await probe()) {
        if (Date.now() > end) { throw new Error('Segment recovery did not converge'); }
        // eslint-disable-next-line no-await-in-loop
        await delay(50);
    }
}

describe('predeclared segment admission during a RabbitMQ publisher disconnect', function () {
    this.timeout(150000);
    let rabbit;
    let connection;
    let publisher;
    let subscriber;
    let sender;
    after(async () => {
        await subscriber?.stop();
        await publisher?.stop();
        await connection?.close();
        await rabbit?.stop();
    });

    it('uses the same receiver to drain preserved inputs after a real disconnect and an unroutable publication', async () => {
        rabbit = await new GenericContainer('rabbitmq:3.13-management')
            .withEnvironment({ RABBITMQ_DEFAULT_USER: 'test', RABBITMQ_DEFAULT_PASS: 'test', RABBITMQ_SERVER_ADDITIONAL_ERL_ARGS: '+S 2:2 +A 2' })
            .withExposedPorts(5672).withWaitStrategy(Wait.forListeningPorts()).start();
        const url = `amqp://test:test@${rabbit.getHost()}:${rabbit.getMappedPort(5672)}`;
        const roles = [
            ['add_user', 'fixture-admitter', 'test-admit'],
            ['set_permissions', '-p', '/', 'fixture-admitter', '(?!)', '^amq[.]default$', '^fixture[.]segments[.]source$']
        ];
        for (const command of roles) {
            // eslint-disable-next-line no-await-in-loop
            assert.equal((await rabbit.exec(['rabbitmqctl', ...command])).exitCode, 0);
        }
        const scoped = new URL(url);
        scoped.username = 'fixture-admitter';
        scoped.password = 'test-admit';
        connection = await amqp.connect(url);
        const admin = await connection.createConfirmChannel();
        const source = 'fixture.segments.source';
        const destination = 'fixture.segments.admitted';
        await admin.assertQueue(source, { durable: true });

        publisher = segmentPublish(scoped.href, destination, { predeclared: true, async connect(...args) {
            const next = await amqp.connect(...args);
            sender = next;
            return next;
        } });
        await publisher.start();
        const retries = [];
        subscriber = amqpSource(scoped.href, source,
            segmentCollector(7, (body) => { return publisher.write(body); }, {
                retryUnroutable: true, enforceEpoch: true, wait() { return delay(50); },
                onRetry(error) { retries.push(error.code); }
            }), { predeclared: true, prefetch: 1 });
        await subscriber.start();
        const lost = sender;
        lost.connection.stream.destroy();
        await until(() => { return !publisher.active(); });
        const inputs = [0, 1, 2].map((id) => { return { type: 'segment', machine: 'fixture', epoch: 7, id }; });
        inputs.forEach((body) => { admin.sendToQueue(source, Buffer.from(JSON.stringify(body)), { persistent: true }); });
        await admin.waitForConfirms();
        await until(() => { return retries.includes('AMQP_DISCONNECTED'); });
        await until(() => { return retries.includes('AMQP_UNROUTABLE') && sender !== lost; });
        assert.equal((await admin.checkQueue(source)).messageCount, 2, 'The in-flight source remains held and the rest stays queued');
        await admin.assertQueue(destination, { durable: true });
        await until(async () => { return (await admin.checkQueue(destination)).messageCount === inputs.length; });
        const received = [];
        for (const input of inputs) {
            // eslint-disable-next-line no-await-in-loop
            const delivery = await admin.get(destination, { noAck: true });
            assert.ok(delivery && input);
            received.push(JSON.parse(delivery.content));
        }
        assert.deepEqual(received, inputs);
        await subscriber.stop();
        assert.equal((await admin.checkQueue(source)).messageCount, 0);
    });
});
