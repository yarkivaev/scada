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

describe('predeclared admission with an existing epoch fence', () => {
    it('selects the predeclared source and epoch fence through the receiver environment', async () => {
        const { default: runHistoryReceiver } = await import('../../../src/infrastructure/deploy/highAvailability/historyReceiver.js');
        const stop = new Error('Verified the subscriber before opening its HTTP API');
        const forwarded = [];
        const settings = {
            SUPERVISOR_WRITER_EPOCH: '4', HISTORY_AMQP_URL: 'amqp://localhost',
            SEGMENT_ADMIT_PREDECLARED_TOPOLOGY: 'true', SEGMENT_ADMIT_ENFORCE_EPOCH: 'true'
        };
        await assert.rejects(runHistoryReceiver(settings, {
            sourceQueue: 'source', destinationQueue: 'destination'
        }, {
            sinkFactory() { return {}; },
            apiFactory() { return {}; },
            outbound: {
                async start() {},
                async write(body) { forwarded.push(body); }
            },
            sourceFactory(url, name, collector, options) {
                assert.equal(url, settings.HISTORY_AMQP_URL);
                assert.equal(name, 'source');
                assert.equal(options.predeclared, true);
                return {
                    async start() {
                        const { applied } = await collector.accept({ content: Buffer.from('{"epoch":3}'), active() { return true; } });
                        assert.equal(applied, false);
                        throw stop;
                    }
                };
            }
        }), stop);
        assert.deepEqual(forwarded, []);
    });

    it('rejects a stale stamped writer while forwarding matching and legacy segments', async () => {
        const { segmentCollector } = await import('../../../src/infrastructure/deploy/highAvailability/historyReceiver.js');
        const forwarded = [];
        const collector = segmentCollector(4, async (body) => { forwarded.push(body); }, {
            retryUnroutable: true, enforceEpoch: true
        });
        const accept = (body) => {
            return collector.accept({ content: Buffer.from(JSON.stringify(body)), active() { return true; } });
        };
        const segment = { type: 'segment', machine: 'fixture' };
        assert.deepEqual(await accept({ ...segment, epoch: 3 }), { applied: false });
        assert.deepEqual(await accept({ ...segment, epoch: 4 }), { applied: true });
        assert.deepEqual(await accept(segment), { applied: true });
        assert.deepEqual(forwarded, [{ ...segment, epoch: 4 }, segment]);
    });
});

it('holds a valid delivery during disconnect and uncertain confirm, then resumes without weakening the epoch fence', async () => {
    const { segmentCollector } = await import('../../../src/infrastructure/deploy/highAvailability/historyReceiver.js');
    const attempts = [];
    const pauses = [];
    const collector = segmentCollector(7, async (body) => {
        attempts.push(body);
        const code = ['AMQP_DISCONNECTED', 'AMQP_CONFIRM_TIMEOUT'][attempts.length - 1];
        if (code) { throw Object.assign(new Error('fixture outage'), { code }); }
    }, { retryUnroutable: true, enforceEpoch: true, async wait() { pauses.push(attempts.length); } });
    function accept(epoch) {
        return collector.accept({ content: Buffer.from(JSON.stringify({ type: 'segment', epoch })), active() { return true; } });
    }
    assert.deepEqual(await accept(6), { applied: false });
    assert.deepEqual(await accept(7), { applied: true });
    assert.deepEqual(attempts.map(({ epoch }) => { return epoch; }), [7, 7, 7]);
    assert.deepEqual(pauses, [1, 2]);
});

it('holds newer phases behind the first uncertain confirmation at broker prefetch greater than one', async () => {
    const { segmentCollector } = await import('../../../src/infrastructure/deploy/highAvailability/historyReceiver.js');
    const order = [];
    let release;
    let entered;
    const pending = new Promise((resolve) => { release = resolve; });
    const retry = new Promise((resolve) => { entered = resolve; });
    const collector = segmentCollector(7, async ({ phase }) => {
        order.push(phase);
        if (order.length === 1) { throw Object.assign(new Error('lost confirm'), { code: 'AMQP_CONFIRM_TIMEOUT' }); }
    }, { retryUnroutable: true, wait() { entered(); return pending; } });
    const deliveries = ['close', 'open', 'refresh'].map((phase) => {
        return collector.accept({ content: Buffer.from(JSON.stringify({ type: 'segment', epoch: 7, phase })), active() { return true; } });
    });
    await retry;
    assert.deepEqual(order, ['close']);
    release();
    await Promise.all(deliveries);
    assert.deepEqual(order, ['close', 'close', 'open', 'refresh']);
});
