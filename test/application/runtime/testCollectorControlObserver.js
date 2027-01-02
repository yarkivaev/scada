import assert from 'node:assert/strict';
import runCollector from '../../../src/application/runtime/runCollector.js';

function options(controlObserver) {
    // Only the in-memory assignment and report below are invoked.
    const env = { COLLECTOR_NODE_ID: 'worker-a', COLLECTOR_CONTROL_ENDPOINTS: 'http://control.invalid' };
    return { registry: new Map(), env, signals: false, controlObserver };
}

describe('collector control observer', () => {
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
