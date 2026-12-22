import assert from 'node:assert/strict';

describe('queue controller runtime wiring', () => {
    it('observes a configured broker without enabling writes or changing assignments', async () => {
        const { default: queueControl } = await import('../../../src/application/control/queueControl.js');
        const now = 100000;
        const config = { node: 'edge', vhost: '/', statePrefix: '/queue-control/edge',
            brokers: [{ node: 'edge', vhost: '/', url: 'http://rabbit.example' }], revisionKeys: ['/plant/catalog'],
            contracts: [{ node: 'edge', vhost: '/', queue: 'orphan', type: 'consumer', owner: 'writer' }] };
        const requests = [];
        let hasWitness = true;
        const runtime = queueControl(config, {
            clock: () => {return now},
            async call(route, input) {
                requests.push([route, input]);
                if (route === '/v3/kv/range') { return {}; }
                if (!hasWitness) { throw new Error('etcd unavailable'); }
                return { succeeded: true, responses: [{ response_range: { kvs: [{ mod_revision: '417' }] } }] };
            },
            connect(options) {
                assert.equal(options.write, false);
                return { async sample() { return { node: 'edge', vhost: '/', complete: true, at: now, bindings: [],
                    queues: [{ name: 'orphan', ready: 300, unacked: 0, consumers: 0, inbound: 1 }] }; } };
            }
        });
        await runtime.tick();
        const health = await runtime.execute({ action: 'health' }, { actor: 'ops', role: 'read' });
        assert.equal(health.queues[0].reason, 'no-consumer');
        assert.equal(health.writesEnabled, false);
        assert.equal(health.witnessAvailable, true);
        assert.match(health.revision, /^[a-f0-9]{64}$/u);
        assert.match(runtime.metrics(), /scada_queue_assignment_witness_available 1/u);
        await assert.rejects(runtime.execute({ action: 'mode', mode: 'autonomous' }, { actor: 'ops', role: 'admin' }), /forbidden/u);
        assert.ok(requests.every(([, request]) => {return request.success?.every(({ request_range: range }) => {return range}) ?? true}));
        hasWitness = false;
        await runtime.tick();
        const degraded = await runtime.execute({ action: 'health' }, { actor: 'ops', role: 'read' });
        assert.equal(degraded.scopes[0].complete, true);
        assert.equal(degraded.witnessAvailable, false);
        assert.equal(degraded.revision, null);
        assert.match(runtime.metrics(), /scada_queue_assignment_witness_available 0/u);
    });
    it('rejects mutation rules that lack declared owners or exact protected binding contracts', async () => {
        const { default: queueControl } = await import('../../../src/application/control/queueControl.js');
        const old = { source: 'feed', queue: 'old', key: 'machine.#' };
        const replacement = { ...old, queue: 'new' };
        const row = { node: 'edge', vhost: '/' };
        const config = { ...row, statePrefix: '/queue-control/edge', revisionKeys: ['/plant/catalog'],
            brokers: [{ ...row, url: 'http://rabbit.example' }], prometheus: { url: 'https://prometheus.example' },
            rules: [{ id: 'retire', binding: old, replacement }],
            contracts: [{ ...row, queue: 'old', type: 'unclassified', bindings: [old] },
                { ...row, queue: 'new', type: 'consumer', owner: 'writer', bindings: [replacement] }] };
        const dependencies = { call() {}, connect() { return {}; } };
        assert.throws(() => { queueControl(config, dependencies); }, /binding contracts/u);
    });
});
