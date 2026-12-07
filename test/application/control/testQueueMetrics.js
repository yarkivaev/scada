import assert from 'node:assert/strict';

describe('queue controller metrics', () => {
    it('exports state and age for declared queues without adding a label for every dynamic subscription', async () => {
        const { default: queueMetrics } = await import('../../../src/application/control/queueMetrics.js');
        const metric = queueMetrics({
            scopes: [{ node: 'edge', vhost: '/', at: 100000, complete: false }],
            queues: [
                { contract: { node: 'edge', vhost: '/', queue: 'readings', type: 'consumer', bindings: [] },
                    state: 'degraded', reason: 'backlog-growing' },
                { contract: { node: 'edge', vhost: '/', queue: 'generated_000123', type: 'unclassified' },
                    state: 'degraded', reason: 'backlog-growing' }
            ]
        });
        assert.match(metric, /scada_queue_observation_timestamp_seconds\{node="edge",vhost="\/"\} 100/u);
        assert.match(metric, /scada_queue_health\{[^}]+queue="readings"[^}]+reason="backlog-growing"\} 1/u);
        assert.match(metric, /scada_queue_dynamic_degraded\{node="edge",vhost="\/"\} 1/u);
        assert.doesNotMatch(metric, /generated_000123/u);
    });
});
