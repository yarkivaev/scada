import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import prometheusLoad from '../../../src/infrastructure/management/prometheusLoad.js';
import { observationConfig } from '../../../src/infrastructure/management/observations.js';

async function withPrometheus(handle, exercise) {
    const server = createServer(handle);
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
        await exercise(`http://127.0.0.1:${server.address().port}`);
    } finally {
        const closed = once(server, 'close');
        server.close();
        await closed;
    }
}

function success(res, resultType, result) {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ status: 'success', data: { resultType, result } }));
}

describe('Prometheus load observations', () => {
    it('reads a configured vector using a GET with server-side authorization', async () => {
        const query = '100 * (1 - avg by (instance) (rate(node_cpu_seconds_total{mode="idle"}[5m])))';
        const requests = [];
        await withPrometheus((req, res) => {
            requests.push({ method: req.method, url: new URL(req.url, 'http://127.0.0.1'), auth: req.headers.authorization });
            success(res, 'vector', [
                { metric: { instance: 'worker-1', other: 'unused' }, value: [10, '14.75'] },
                { metric: { instance: 'worker-2' }, value: [10, '0'] },
                { metric: { instance: 'unavailable' }, value: [10, 'NaN'] },
                { metric: { instance: 'invalid' }, value: [10, null] }
            ]);
        }, async (url) => {
            const reader = prometheusLoad({
                site: 'central', url, tokenEnv: 'MONITOR_TOKEN',
                metrics: [{ name: 'cpu', query, unit: '%', resourceLabel: 'instance' }]
            }, { MONITOR_TOKEN: 'read-only-example' });
            assert.equal(reader.site, 'central');
            assert.deepEqual(await reader.sample(), [
                { name: 'cpu', unit: '%', resource: 'worker-1', value: 14.75 },
                { name: 'cpu', unit: '%', resource: 'worker-2', value: 0 }
            ]);
        });
        assert.equal(requests.length, 1);
        assert.equal(requests[0].method, 'GET');
        assert.equal(requests[0].url.pathname, '/api/v1/query');
        assert.equal(requests[0].url.searchParams.get('query'), query);
        assert.equal(requests[0].url.searchParams.get('limit'), '201');
        assert.equal(requests[0].auth, 'Bearer read-only-example');
    });

    it('reports failing or empty queries separately alongside a scalar', async () => {
        await withPrometheus((req, res) => {
            const query = new URL(req.url, 'http://127.0.0.1').searchParams.get('query');
            if (query === 'missing') {
                success(res, 'vector', []);
            } else if (query === 'invalid') {
                res.writeHead(503);
                res.end('secret backend diagnostics');
            } else {
                success(res, 'scalar', [10, '3.5']);
            }
        }, async (url) => {
            const reader = prometheusLoad({ site: 'central', url, metrics: [
                { name: 'load', unit: 'count', query: 'scalar(load)' },
                { name: 'not-observed', unit: 'bytes', query: 'missing' },
                { name: 'bad', unit: 'bytes', query: 'invalid' }
            ] });
            assert.deepEqual(await reader.sample(), [
                { name: 'load', unit: 'count', value: 3.5 },
                { name: 'not-observed', unit: 'bytes', error: 'no finite Prometheus samples' },
                { name: 'bad', unit: 'bytes', error: 'Prometheus query failed' }
            ]);
        });
    });

    it('bounds the bytes and series of a configured query response', async () => {
        await withPrometheus((req, res) => {
            const query = new URL(req.url, 'http://127.0.0.1').searchParams.get('query');
            if (query === 'body') {
                res.end(' '.repeat(1024 * 1024 + 1));
                return;
            }
            success(res, 'vector', Array.from({ length: 201 }, () => { return { value: [10, '3.5'] }; }));
        }, async (url) => {
            const reader = prometheusLoad({ site: 'central', url, metrics: [
                { name: 'bytes', unit: 'count', query: 'body' },
                { name: 'series', unit: 'count', query: 'vector' }
            ] });
            assert.deepEqual(await reader.sample(), [
                { name: 'bytes', unit: 'count', error: 'Prometheus query failed' },
                { name: 'series', unit: 'count', error: 'too many Prometheus series for this query' }
            ]);
        });
    });

    it('keeps redirects from forwarding the request or credential', async () => {
        let requests = 0;
        await withPrometheus((req, res) => {
            requests += 1;
            res.writeHead(302, { location: '/redirected' });
            res.end();
        }, async (url) => {
            const reader = prometheusLoad({
                site: 'central', url, tokenEnv: 'MONITOR_TOKEN',
                metrics: [{ name: 'cpu', unit: '%', query: 'load' }]
            }, { MONITOR_TOKEN: 'read-only-example' });
            assert.deepEqual(await reader.sample(), [{ name: 'cpu', unit: '%', error: 'Prometheus query failed' }]);
        });
        assert.equal(requests, 1);
    });

    it('rejects non-loopback plaintext and missing configured credentials', () => {
        assert.throws(() => { prometheusLoad({ url: 'http://192.0.2.1' }, {}); }, /HTTPS origin/u);
        assert.throws(() => {
            prometheusLoad({ url: 'https://example.invalid', tokenEnv: 'MONITOR_TOKEN' }, {});
        }, /missing credential MONITOR_TOKEN/u);
    });

    it('only allows explicit Kubernetes service HTTP for anonymous queries', () => {
        const url = 'http://metrics.monitoring.svc:80';
        const config = { site: 'central', url, internalService: true, metrics: [] };
        assert.equal(prometheusLoad(config, {}).site, 'central');
        assert.throws(() => {
            prometheusLoad({ ...config, tokenEnv: 'MONITOR_TOKEN' }, { MONITOR_TOKEN: 'read-only-example' });
        }, /unauthenticated Kubernetes service/u);
        assert.throws(() => {
            prometheusLoad({ ...config, url: 'http://metrics.monitoring.svc.example.invalid' }, {});
        }, /unauthenticated Kubernetes service/u);
        assert.throws(() => {
            prometheusLoad({ ...config, url: `${url}/proxy` }, {});
        }, /unauthenticated Kubernetes service/u);
    });

    it('reads instant queries from one exact Kubernetes service with query encoding', async () => {
        const query = 'sum(rate(queue_messages{vhost="/",queue="line+1"}[5m]))';
        const kubernetes = { context: 'edge', namespace: 'monitor', service: 'prometheus', port: 'http' };
        const metrics = [{ name: 'delivery-rate', query, unit: 'messages/s', resourceLabel: 'queue' }];
        const config = { site: 'edge', kubernetes, metrics };
        assert.equal(observationConfig.safeParse({ prometheus: { edge: config } }).success, true);
        for (const extra of [{ url: 'https://example.invalid' }, { tokenEnv: 'TOKEN' }, { internalService: false }]) {
            assert.equal(observationConfig.safeParse({ prometheus: { edge: { ...config, ...extra } } }).success, false);
        }
        const requests = [];
        const source = prometheusLoad(config, {}, {
            async run(binary, args, timeout) {
                requests.push({ binary, args, timeout });
                return JSON.stringify({ status: 'success', data: {
                    resultType: 'vector', result: [{ metric: { queue: 'line+1' }, value: [10, '1.5'] }]
                } });
            }
        });
        assert.deepEqual(await source.sample(), [
            { name: 'delivery-rate', unit: 'messages/s', resource: 'line+1', value: 1.5 }
        ]);
        assert.equal(requests.length, 1);
        const [{ binary, args, timeout }] = requests;
        const url = new URL(args.at(-1), 'https://kubernetes.invalid');
        assert.equal(binary, 'kubectl');
        assert.deepEqual(args.slice(0, -1), ['get', '--context=edge', '--request-timeout=5s', '--raw']);
        assert.equal(url.pathname, '/api/v1/namespaces/monitor/services/http:prometheus:http/proxy/api/v1/query');
        assert.equal(url.searchParams.get('query'), query);
        assert.equal(url.searchParams.get('limit'), '201');
        assert.equal(timeout, 6000);
    });

    it('bounds concurrent Kubernetes queries across monitoring sources and hides command failures', async () => {
        const kubernetes = { context: 'edge', namespace: 'monitor', service: 'prometheus', port: 'http' };
        const metrics = Array.from({ length: 6 }, (unused, index) => {
            return { name: `queue-${index}`, query: `queue_${index}`, unit: 'messages' };
        });
        let current = 0;
        let peak = 0;
        async function run() {
            current += 1;
            peak = Math.max(peak, current);
            await new Promise((resolve) => { setImmediate(resolve); });
            current -= 1;
            throw new Error('private Kubernetes command output');
        }
        const sources = ['left', 'right'].map((site) => { return prometheusLoad({ site, kubernetes, metrics }, {}, { run }); });
        const groups = await Promise.all(sources.map((source) => { return source.sample(); }));
        assert.equal(peak, 6);
        assert.equal(groups.flat().length, 12);
        assert.ok(groups.flat().every(({ error }) => { return error === 'Prometheus query failed'; }));
    });
});
