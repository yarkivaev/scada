import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { runCollector } from '@yarkivaev/scada/runtime';

function options(controlObserver) {
    // Only the in-memory assignment and report below are invoked.
    const env = { COLLECTOR_NODE_ID: 'worker-a', COLLECTOR_CONTROL_ENDPOINTS: 'http://control.invalid' };
    return { registry: new Map(), env, signals: false, controlObserver };
}

describe('collector control observer', () => {
    it('keeps a single assignment read and unmodified report when no observer is installed', async () => {
        const calls = [];
        const reported = Promise.withResolvers();
        const value = Buffer.from(JSON.stringify({ generation: 3, assignments: [] })).toString('base64');
        const gateway = createServer(async (request, response) => {
            const chunks = [];
            for await (const chunk of request) { chunks.push(chunk); }
            const body = JSON.parse(Buffer.concat(chunks).toString());
            calls.push([request.url, Buffer.from(body.key, 'base64').toString()]);
            if (request.url === '/v3/kv/range') {
                response.end(JSON.stringify({ kvs: [{ value }] }));
            } else {
                response.end('{}');
                reported.resolve(JSON.parse(Buffer.from(body.value, 'base64').toString()));
            }
        });
        gateway.listen(0, '127.0.0.1');
        await once(gateway, 'listening');
        let collector;
        let timer;
        try {
            const env = { COLLECTOR_NODE_ID: 'worker-a',
                COLLECTOR_CONTROL_ENDPOINTS: `http://127.0.0.1:${gateway.address().port}` };
            collector = await runCollector({ registry: new Map(), env, signals: false });
            const timeout = new Promise((resolve, reject) => {
                timer = setTimeout(() => { reject(Error('Missing report')); }, 1500);
            });
            const report = await Promise.race([reported.promise, timeout]);
            assert.equal(report.nodeId, 'worker-a');
            assert.equal(report.appliedGeneration, 3);
            assert.equal(report.sequence, 1);
            assert.equal(Object.hasOwn(report, 'proof'), false);
            assert.deepEqual(calls, [['/v3/kv/range', '/scada/control/assignments/worker-a'],
                ['/v3/kv/put', '/scada/control/reports/worker-a']]);
        } finally {
            clearTimeout(timer);
            try { await collector?.stop(); }
            finally { await new Promise(resolve => { gateway.close(resolve); }); }
        }
    });

    it('wraps the existing store and waits for the pending report before closing once', async () => {
        const events = [];
        const entered = Promise.withResolvers();
        const release = Promise.withResolvers();
        const closing = Promise.withResolvers();
        const closed = Promise.withResolvers();
        const collector = await runCollector(options(({ store, nodeId }) => {
            assert.equal(nodeId, 'worker-a');
            assert.equal(typeof store.assignment, 'function');
            assert.equal(typeof store.report, 'function');
            events.push('open');
            return {
                store: {
                    assignment(id) {
                        events.push(['assignment', id]);
                        return { generation: 3, assignments: [] };
                    },
                    async report(id, value) {
                        events.push(['report', id, value.nodeId, value.sequence, value.appliedGeneration]);
                        entered.resolve();
                        await release.promise;
                        events.push('ack');
                    }
                },
                async close() {
                    events.push('closing');
                    closing.resolve();
                    await closed.promise;
                    events.push('closed');
                }
            };
        }));
        try {
            await entered.promise;
            const stopped = collector.stop();
            assert.equal(collector.stop(), stopped);
            release.resolve();
            await closing.promise;
            assert.deepEqual(events, ['open', ['assignment', 'worker-a'], ['report', 'worker-a', 'worker-a', 1, 3], 'ack', 'closing']);
            closed.resolve();
            await stopped;
            assert.equal(events.at(-1), 'closed');
        } finally {
            release.resolve();
            closed.resolve();
            await collector.stop();
        }
        assert.equal(events.length, 6);
    });

    it('skips the factory entirely for a local manifest', async () => {
        const config = options(() => { assert.fail('no control store'); });
        config.env = { COLLECTOR_MANIFEST: '{"assignments":[]}' };
        const collector = await runCollector(config);
        await collector.stop();
    });

    it('rejects a broken decorator without silently starting an unobserved agent', async () => {
        const events = [];
        await assert.rejects(runCollector(options(() => {
            return { store: {}, close() { events.push('close'); } };
        })), /assignment and report/u);
        assert.deepEqual(events, ['close']);
        await assert.rejects(runCollector(options(() => { return {}; })), /provide close/u);
        await assert.rejects(runCollector(options(() => { throw Error('observer unavailable'); })), /observer unavailable/u);
    });

    it('closes the observer on agent setup failure and still releases owned services if close fails', async () => {
        const events = [];
        const config = options(({ store }) => {
            return { store, close() { events.push('observer'); throw Error('close failed'); } };
        });
        delete config.env.COLLECTOR_NODE_ID;
        config.deliveryQueue = { open() {}, close() { events.push('queue'); } };
        await assert.rejects(runCollector(config), error => {
            assert.ok(error instanceof AggregateError);
            assert.deepEqual(error.errors.map(item => { return item.message; }), ['Control node id required', 'close failed']);
            return true;
        });
        assert.deepEqual(events, ['observer', 'queue']);
    });
});
