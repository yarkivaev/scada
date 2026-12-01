import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { controlObservation } from '../../../src/infrastructure/deploy/index.js';

async function listen(handler) {
    const server = createServer(handler);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { server, url: `http://127.0.0.1:${server.address().port}` };
}

describe('control observation endpoint', () => {
    it('returns projected control data for the one read-only endpoint', async () => {
        const requests = [];
        const catalog = { nodes: [{ id: 'reader', capacity: 3 }], tasks: [{ taskId: 'meter', cost: 1 }] };
        const assignments = { assignments: [{ taskId: 'meter', spec: { password: 'secret-in-store' } }] };
        function row(path, value) {
            return { key: Buffer.from(path).toString('base64'), value: Buffer.from(JSON.stringify(value)).toString('base64') };
        }
        const backend = await listen((req, res) => {
            requests.push(req.url);
            res.end(JSON.stringify({ kvs: [row('/control/catalog', catalog), row('/control/assignments/reader', assignments)] }));
        });
        const observer = await listen(controlObservation({ keyPrefix: '/control', quorum: false },
            { CONTROL_ENDPOINTS: backend.url }));
        try {
            const path = `${observer.url}/v1/observations/control`;
            assert.equal((await fetch(`${observer.url}/v3/kv/range`)).status, 404);
            assert.equal((await fetch(path, { method: 'POST' })).status, 405);
            const [response, repeated] = await Promise.all([fetch(path), fetch(`${path}?timeout=8s`)]);
            assert.equal(response.status, 200);
            assert.equal(response.headers.get('cache-control'), 'no-store');
            const data = await response.json();
            assert.deepEqual(await repeated.json(), data);
            assert.deepEqual(data.metrics.map(({ name, value }) => { return [name, value]; }),
                [['assigned-tasks', 1], ['assigned-cost', 1], ['capacity', 3]]);
            assert.doesNotMatch(JSON.stringify(data), /secret-in-store/u);
            assert.deepEqual(requests, ['/v3/kv/range']);
        } finally {
            observer.server.close();
            backend.server.close();
        }
    });

    it('returns a fixed error when the control backend fails', async () => {
        const backend = await listen((_req, res) => { res.writeHead(500).end('secret backend diagnostic'); });
        const observer = await listen(controlObservation({ quorum: false }, { CONTROL_ENDPOINTS: backend.url }));
        try {
            const response = await fetch(`${observer.url}/v1/observations/control`);
            assert.equal(response.status, 503);
            assert.deepEqual(await response.json(), { error: 'control observation unavailable' });
        } finally {
            observer.server.close();
            backend.server.close();
        }
    });
});
