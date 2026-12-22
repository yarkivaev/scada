import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import rabbitmqLoad from '../../../src/infrastructure/management/rabbitmqLoad.js';

describe('RabbitMQ management observations', () => {
    it('uses the configured Kubernetes tunnel for the entire queue sample', async () => {
        const calls = [];
        const server = createServer((req, res) => {
            const url = new URL(req.url, 'http://127.0.0.1');
            const page = Number(url.searchParams.get('page'));
            calls.push([url.pathname, page, req.headers.authorization]);
            res.end(JSON.stringify({ page_count: 2, items: [{ name: `q${page}`, messages_ready: page }] }));
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        try {
            let tunnels = 0;
            const kubernetes = { context: 'test', namespace: 'plant', pod: 'broker-0', port: 15672 };
            const source = rabbitmqLoad({
                site: 'test', kubernetes, vhost: '/', username: 'observer', passwordEnv: 'BROKER_PASSWORD'
            }, { BROKER_PASSWORD: 'test-secret' }, {
                async forward(options, use) {
                    tunnels += 1;
                    assert.deepEqual(options, {
                        context: 'test', namespace: 'plant', target: 'pod/broker-0', port: 15672, timeout: 4000
                    });
                    return use(`http://127.0.0.1:${server.address().port}`);
                }
            });
            assert.deepEqual((await source.sample()).map(({ name, ready }) => { return [name, ready]; }), [
                ['q1', 1], ['q2', 2]
            ]);
            const auth = `Basic ${Buffer.from('observer:test-secret').toString('base64')}`;
            assert.deepEqual(calls, [['/api/queues/%2F', 1, auth], ['/api/queues/%2F', 2, auth]]);
            assert.equal(tunnels, 1);
        } finally {
            server.close();
        }
    });
});
