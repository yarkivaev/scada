import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';

describe('queue control RabbitMQ adapter', () => {
    function fixture() {
        const sent = [];
        const binding = { source: 'telemetry', destination: 'readings', destination_type: 'queue', routing_key: 'meter.#',
            arguments: {}, properties_key: 'meter%#' };
        const responses = {
            '/api/queues/%2F': { page_count: 1, items: [{ name: 'readings', node: 'rabbit@edge', messages_ready: 6,
                messages_unacknowledged: 1, consumers: 1, message_bytes: 4096, message_stats: { publish: 50, ack: 44 } }] },
            '/api/bindings/%2F': [binding], '/api/shovels/%2F': [{ name: 'archive', state: 'running' }],
            '/api/consumers/%2F': [{ queue: { name: 'readings' }, consumer_tag: 'fixture-writer', active: true, channel_details: { user: 'fixture-consumer' } }],
            '/api/nodes': [{ name: 'rabbit@edge', uptime: 123456 }]
        };
        const server = createServer((req, res) => {
            const { pathname } = new URL(req.url, 'http://localhost');
            sent.push([req.method, pathname]);
            if (req.method === 'GET') {
                res.writeHead(responses[pathname] ? 200 : 503);
                res.end(JSON.stringify(responses[pathname] ?? {}));
            } else {
                res.writeHead(204).end();
            }
        });
        return {
            binding, responses, sent,
            async withBroker(action, options = {}) {
                server.listen(0, '127.0.0.1');
                await once(server, 'listening');
                try {
                    const { default: broker } = await import('../../../src/infrastructure/management/rabbitmqQueueAccess.js');
                    return await action(broker({ url: `http://127.0.0.1:${server.address().port}`, node: 'edge', vhost: '/',
                        ownerTags: { writer: { tag: 'fixture-writer', user: 'fixture-consumer' } }, ...options }));
                } finally { await new Promise((resolve) => { server.close(resolve); }); }
            }
        };
    }

    it('reads complete topology with authenticated consumer identity and rate counters', async () => {
        const rabbit = fixture();
        await rabbit.withBroker(async (broker) => {
            const snapshot = await broker.sample();
            assert.equal(snapshot.complete, true);
            assert.equal(snapshot.shovels.archive, 'running');
            assert.deepEqual(snapshot.queues[0].owners, ['writer']);
            assert.equal(snapshot.queues[0].acknowledged, 44);
            assert.equal(snapshot.queues[0].inbound, 1);
            assert.equal(snapshot.bindings[0].propertiesKey, 'meter%#');
        });
        assert.ok(rabbit.sent.every(([method]) => {return method === 'GET'}));
    });

    it('reports shovel endpoints without credentials and treats missing endpoint data as incomplete', async () => {
        const rabbit = fixture();
        const shovels = rabbit.responses['/api/shovels/%2F'];
        Object.assign(shovels[0], { src_queue: 'readings', dest_queue: 'copy',
            src_uri: 'amqp://user:secret@localhost/%2F', dest_uri: 'amqp://user:secret@localhost/standby' });
        await rabbit.withBroker(async (broker) => {
            const sample = await broker.sample();
            assert.deepEqual(sample.queueReferences, [
                { queue: 'readings', name: 'archive', kind: 'shovel-source', vhost: '/' },
                { queue: 'copy', name: 'archive', kind: 'shovel-destination', vhost: 'standby' }
            ]);
            assert.doesNotMatch(JSON.stringify(sample), /secret|amqp:/u);
            shovels.push({ name: 'exchange', state: 'running', src_queue: 'readings', dest_exchange: 'events' });
            assert.equal((await broker.sample()).queueReferencesComplete, false);
            shovels.pop();
            shovels.push({ name: 'unknown', state: 'terminated' });
            assert.equal((await broker.sample()).queueReferencesComplete, false);
        }, { write: false, auditReferences: true, shovels: false });
        assert.ok(rabbit.sent.every(([method]) => {return method === 'GET'}));
    });

    it('requires the configured RabbitMQ identity in addition to the consumer tag', async () => {
        const rabbit = fixture();
        rabbit.responses['/api/consumers/%2F'][0].channel_details.user = 'different-account';
        await rabbit.withBroker(async (broker) => {
            assert.deepEqual((await broker.sample()).queues[0].owners, []);
        });
    });

    it('rejects incomplete snapshots and preserves the exact binding identity in writes', async () => {
        const rabbit = fixture();
        await rabbit.withBroker(async (broker) => {
            delete rabbit.responses['/api/consumers/%2F'];
            await assert.rejects(broker.sample(), /HTTP 503/u);
            await broker.detach({ source: 'telemetry', queue: 'readings', propertiesKey: 'meter%#' });
            await broker.attach({ source: 'telemetry', queue: 'readings', key: 'meter.#', arguments: {} });
        });
        assert.deepEqual(rabbit.sent.filter(([method]) => {return method !== 'GET'}), [
            ['DELETE', '/api/bindings/%2F/e/telemetry/q/readings/meter%25%23'],
            ['POST', '/api/bindings/%2F/e/telemetry/q/readings']
        ]);
    });
});
