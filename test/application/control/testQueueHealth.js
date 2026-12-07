import assert from 'node:assert/strict';

describe('queue health', () => {
    const contract = { node: 'edge', vhost: '/', queue: 'readings', type: 'consumer', owner: 'writer' };
    const observed = (queue, age = 0) => {return { node: 'edge', vhost: '/', complete: true, at: 900000 - age, queues: [queue] }};
    const readings = { name: 'readings', ready: 10, unacked: 0, consumers: 1, owners: ['writer'], inbound: 1 };
    async function check(queue, previous = [], extra = {}) {
        const { default: assess } = await import('../../../src/application/control/queueHealth.js');
        return assess({ contracts: [contract], observation: [observed(queue)], previous, now: 900000, ...extra })[0];
    }

    it('requires evidence of the intended consumer and reports unknown observations', async () => {
        assert.equal((await check(readings)).state, 'healthy');
        assert.equal((await check({ ...readings, owners: [] })).reason, 'consumer-unverified');
        assert.equal((await check(readings, [], { observation: [observed(readings, 90001)] })).state, 'unknown');
        assert.equal((await check(readings, [], { observation: [{ ...observed(readings), complete: false }] })).state, 'unknown');
    });

    it('ignores a quiet empty queue and detects a receiving queue without a consumer', async () => {
        assert.equal((await check({ ...readings, ready: 0, inbound: 0, consumers: 0 })).state, 'idle');
        assert.equal((await check({ ...readings, consumers: 0 })).reason, 'no-consumer');
    });

    it('distinguishes increasing backlog from a single spike or a counter reset', async () => {
        const row = (step) => {return { ...readings, ready: 10 + step * 50, published: step * 100, acknowledged: step * 50, generation: 'first' }};
        const history = [0, 1, 2].map((step) => { return observed(row(step), (3 - step) * 300000); });
        assert.equal((await check(row(3), history, { minGrowth: 100 })).reason, 'backlog-growing');
        assert.equal((await check(row(3), history.slice(1), { minGrowth: 100 })).state, 'healthy');
        assert.equal((await check({ ...row(3), published: 1, generation: 'second' }, history, { minGrowth: 100 })).state, 'healthy');
    });

    it('reports growing runtime-created queues without treating anonymous consumers as managed', async () => {
        const { default: assess } = await import('../../../src/application/control/queueHealth.js');
        function sample(step) {
            return observed({ ...readings, name: 'client-qos1', owners: [], ready: 10 + step * 50,
                published: step * 100, acknowledged: step * 50, generation: 'first' }, (3 - step) * 300000);
        }
        const [result] = assess({ contracts: [], observation: [sample(3)], previous: [sample(0), sample(1), sample(2)], now: 900000 });
        assert.equal(result.contract.type, 'unclassified');
        assert.equal(result.reason, 'backlog-growing');
    });

    it('requires an actual storage bound before calling a reserve healthy', async () => {
        const reserve = { ...contract, type: 'reserve', maxBytes: 4096, recovery: 'replay the protected replica' };
        const unbounded = { ...readings, bytes: 2048, consumers: 0 };
        assert.equal((await check(unbounded, [], { contracts: [reserve] })).reason, 'reserve-policy-unverified');
        assert.equal((await check({ ...unbounded, maxBytes: 4096, overflow: 'reject-publish' }, [], { contracts: [reserve] })).state, 'reserve');
        assert.equal((await check({ ...unbounded, maxBytes: 4096, overflow: 'drop-head' }, [], { contracts: [reserve] })).state, 'unknown');
    });

    it('requires a shovel to lead to a verified downstream consumer', async () => {
        const { default: assess } = await import('../../../src/application/control/queueHealth.js');
        const target = { ...contract, node: 'hub' };
        const forward = { ...contract, type: 'shovel', shovel: 'route', target };
        const input = observed(readings);
        const hub = { ...input, node: 'hub' };
        const state = (status, queues) => {return assess({
            contracts: [forward, target], now: 900000,
            observation: [{ ...input, shovels: { route: status } }, { ...hub, queues }]
        })[0]};
        assert.equal(state('running', [readings]).state, 'healthy');
        assert.equal(state('running', [{ ...readings, consumers: 0 }]).reason, 'downstream-unverified');
        assert.equal(state('terminated', [readings]).reason, 'shovel-stopped');
    });
});
