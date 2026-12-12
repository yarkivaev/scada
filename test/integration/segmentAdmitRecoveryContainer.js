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
        let confirmLost = false;
        let loseConfirm = false;
        await admin.assertQueue(source, { durable: true });

        publisher = segmentPublish(scoped.href, destination, { predeclared: true, async connect(...args) {
            const next = await amqp.connect(...args);
            sender = next;
            const channelFor = next.createConfirmChannel.bind(next);
            next.createConfirmChannel = async () => {
                const channel = await channelFor();
                const publish = channel.publish.bind(channel);
                const returned = new Set();
                channel.on('return', ({ properties }) => { returned.add(properties.headers['x-source-to-sink-publish-id']); });
                channel.publish = (exchange, key, body, options, confirmed) => {
                    const id = options.headers['x-source-to-sink-publish-id'];
                    return publish(exchange, key, body, options, (error) => {
                        if (loseConfirm && !confirmLost && !error && !returned.has(id)) {
                            confirmLost = true;
                            next.connection.stream.destroy();
                            return;
                        }
                        confirmed(error);
                    });
                };
                return channel;
            };
            return next;
        } });
        await publisher.start();
        const retries = [];
        subscriber = amqpSource(scoped.href, source,
            segmentCollector(7, (body) => { return publisher.write(body); }, {
                retryUnroutable: true, enforceEpoch: true, wait() { return delay(50); },
                onRetry(error) { retries.push(error.code); }
            }), { predeclared: true, prefetch: 16 });
        await subscriber.start();
        const lost = sender;
        lost.connection.stream.destroy();
        await until(() => { return !publisher.active(); });
        const inputs = [
            { type: 'segment', machine: 'fixture', epoch: 7, name: 'on', start: 1000, end: 2000 },
            { type: 'segment', machine: 'fixture', epoch: 7, name: 'off', start: 2000, end: 2000 },
            { type: 'segment', machine: 'fixture', epoch: 7, name: 'off', start: 2000, end: 3000 }
        ];
        inputs.forEach((body) => { admin.sendToQueue(source, Buffer.from(JSON.stringify(body)), { persistent: true }); });
        await admin.waitForConfirms();
        await until(() => { return retries.includes('AMQP_DISCONNECTED'); });
        await until(() => { return retries.includes('AMQP_UNROUTABLE') && sender !== lost; });
        loseConfirm = true;
        await admin.assertQueue(destination, { durable: true });
        const expected = [inputs[0], ...inputs];
        await until(async () => { return (await admin.checkQueue(destination)).messageCount === expected.length; });
        const received = [];
        for (const input of expected) {
            // eslint-disable-next-line no-await-in-loop
            const delivery = await admin.get(destination, { noAck: true });
            assert.ok(delivery && input);
            received.push(JSON.parse(delivery.content));
        }
        assert.equal(confirmLost, true);
        assert.deepEqual(received, expected, 'Retry the uncertain close before publishing open and refresh');
        await until(async () => {
            const status = await rabbit.exec(['rabbitmqctl', '-q', 'list_queues', 'name',
                'messages_ready', 'messages_unacknowledged', '--formatter=json']);
            assert.equal(status.exitCode, 0);
            const queue = JSON.parse(status.output).find(({ name }) => { return name === source; });
            return queue?.messages_ready === 0 && queue.messages_unacknowledged === 0;
        });
        await subscriber.stop();
        assert.equal((await admin.checkQueue(source)).messageCount, 0);
    });
});
