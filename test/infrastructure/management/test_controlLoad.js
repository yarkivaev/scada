import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import controlLoad from '../../../src/infrastructure/management/controlLoad.js';

async function listening(handler) {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const resource = `127.0.0.1:${server.address().port}`;
    return { server, resource, endpoint: `http://${resource}` };
}

describe('quorum controller load observations', () => {
    it('reads control observations through the dedicated Kubernetes Service without local etcd credentials', async () => {
        const expected = [{ name: 'etcd-voters', unit: 'members', value: 3 }];
        const source = controlLoad({ site: 'central', kubernetes: {
            context: 'edge', namespace: 'apps', service: 'control-observer', port: 'http'
        } }, {}, {
            async run(binary, args) {
                assert.equal(binary, 'kubectl');
                assert.deepEqual(args, ['get', '--context=edge', '--request-timeout=5s', '--raw',
                    '/api/v1/namespaces/apps/services/http:control-observer:http/proxy/v1/observations/control']);
                return JSON.stringify({ metrics: expected });
            }
        });
        assert.deepEqual(await source.sample(), expected);
    });

    it('reads actual placement from the control store without requesting any writes', async () => {
        const requests = [];
        const kvs = Object.entries({
            catalog: { version: '1', nodes: [{ id: 'local', capacity: 12 }, { id: 'remote', capacity: 6 }],
                tasks: [{ taskId: 'meter', cost: 3 }] },
            'assignments/local': { assignments: [{ taskId: 'meter', spec: { password: 'private' } }] },
            'assignments/remote': { assignments: [] }
        }).map(([key, value]) => {
            return { key: Buffer.from(`/test/${key}`).toString('base64'),
                value: Buffer.from(JSON.stringify(value)).toString('base64') };
        });
        const server = createServer((req, res) => {
            requests.push(req.url);
            req.resume();
            res.end(JSON.stringify({ kvs }));
        });
        server.listen(0, '127.0.0.1');
        await once(server, 'listening');
        try {
            const { port } = server.address();
            const source = controlLoad({ site: 'edge', envPrefix: 'SCADA_TEST', keyPrefix: '/test' },
                { SCADA_TEST_ENDPOINTS: `http://127.0.0.1:${port}` });
            const metrics = await source.sample();
            assert.deepEqual(requests, ['/v3/kv/range']);
            assert.deepEqual(metrics.map(({ name, resource, value }) => { return [name, resource, value]; }), [
                ['assigned-tasks', 'local', 1], ['assigned-cost', 'local', 3], ['capacity', 'local', 12],
                ['assigned-tasks', 'remote', 0], ['assigned-cost', 'remote', 0], ['capacity', 'remote', 6]
            ]);
            assert.doesNotMatch(JSON.stringify(metrics), /private/u);
        } finally {
            server.close();
        }
    });

    it('checks member status without the store token and counts only actual voters', async () => {
        const rpc = [];
        const leader = '18446744073709551614';
        const learner = '18446744073709551613';
        const membership = [{ ID: leader }, { ID: learner, isLearner: true }, { ID: '1' }];
        const first = await listening((req, res) => {
            rpc.push([req.url, req.headers.authorization]);
            req.resume();
            const value = {
                '/v3/auth/authenticate': { token: 'test-token' },
                '/v3/kv/range': { kvs: [] },
                '/v3/cluster/member/list': { members: membership },
                '/v3/maintenance/status': { header: { member_id: leader }, leader }
            }[req.url];
            res.end(JSON.stringify(value));
        });
        const second = await listening((req, res) => {
            rpc.push([req.url, req.headers.authorization]);
            req.resume();
            res.end(JSON.stringify({ header: { member_id: learner }, leader }));
        });
        const down = await listening((req, res) => {
            rpc.push([req.url, req.headers.authorization]);
            req.resume();
            res.writeHead(503).end('{}');
        });
        try {
            const source = controlLoad({ site: 'edge', envPrefix: 'SCADA_TEST', keyPrefix: '/test', quorum: true }, {
                SCADA_TEST_ENDPOINTS: [first, second, down].map(({ endpoint }) => { return endpoint; }).join(', '),
                SCADA_TEST_USERNAME: 'reader', SCADA_TEST_PASSWORD: 'separate-password'
            });
            const rows = await source.sample();
            function value(name, resource) {
                return rows.find((row) => { return row.name === name && row.resource === resource; })?.value;
            }
            assert.equal(value('etcd-endpoint-up', first.resource), 1);
            assert.equal(value('etcd-endpoint-up', second.resource), 1);
            assert.equal(value('etcd-endpoint-up', down.resource), 0);
            assert.equal(value('etcd-member-leader', first.resource), 1);
            assert.equal(value('etcd-member-leader', second.resource), 0);
            assert.equal(value('etcd-voters'), 2);
            assert.equal(value('etcd-voters-reachable'), 1);
            assert.equal(value('etcd-voters-required'), 2);
            assert.ok(rows.some((row) => { return row.name === 'control-placement' && row.error; }));
            assert.deepEqual(rpc.filter(([, token]) => { return token !== undefined; }), [
                ['/v3/kv/range', 'test-token']
            ]);
            assert.equal(rpc.filter(([path]) => { return path === '/v3/auth/authenticate'; }).length, 1);
        } finally {
            [first, second, down].forEach(({ server }) => { server.close(); });
        }
    });
});
