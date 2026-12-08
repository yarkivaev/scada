import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import segmentPublish from '../../../src/infrastructure/deploy/highAvailability/segmentPublish.js';

describe('segment admit publisher without topology ownership', () => {
    it('uses a mandatory confirm without declaring topology and rejects returned publications', async () => {
        const connection = new EventEmitter();
        const channel = new EventEmitter();
        let routed = true;
        channel.close = async () => {};
        connection.close = async () => {};
        connection.createConfirmChannel = async () => { return channel; };
        channel.publish = (exchange, key, body, options, confirm) => {
            assert.equal(exchange, '');
            assert.equal(key, 'declared-destination');
            assert.equal(body.toString(), '{"segment":1}');
            assert.equal(options.persistent, true);
            assert.equal(options.mandatory, true);
            if (!routed) {
                channel.emit('return', { properties: { headers: options.headers }, fields: { replyText: 'NO_ROUTE' } });
            }
            confirm(null);
            return true;
        };
        const publisher = segmentPublish('amqp://localhost', 'declared-destination', {
            predeclared: true, connect: async () => { return connection; }
        });
        await publisher.start();
        try {
            await publisher.write({ segment: 1 });
            routed = false;
            await assert.rejects(publisher.write({ segment: 1 }), { code: 'AMQP_UNROUTABLE' });
        } finally {
            await publisher.stop();
        }
    });
});

describe('predeclared admit route temporarily missing', () => {
    it('holds the current delivery until a previously unroutable publication succeeds', async () => {
        const { segmentCollector } = await import('../../../src/infrastructure/deploy/highAvailability/historyReceiver.js');
        let attempts = 0;
        let pauses = 0;
        const collector = segmentCollector(1, async () => {
            attempts += 1;
            if (attempts === 1) { throw Object.assign(new Error('returned'), { code: 'AMQP_UNROUTABLE' }); }
        }, { retryUnroutable: true, async wait() { pauses += 1; } });
        const delivery = { content: Buffer.from('{"segment":1}'), active() { return true; } };
        assert.deepEqual(await collector.accept(delivery), { applied: true });
        assert.equal(attempts, 2);
        assert.equal(pauses, 1);
    });
});
