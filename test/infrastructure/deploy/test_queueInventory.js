import assert from 'node:assert/strict';
import { applyQueueInventory, compileQueueInventory, retireQueueResources } from '../../../src/infrastructure/deploy/index.js';

const node = 'alpha';
const vhost = '/mill';
const declarations = {
    node, vhost, queues: ['readings', 'standby'], retireEmpty: ['old'], unbound: ['standby'],
    bindings: [['events', 'readings', 'motor.*', { priority: 1 }], ['events', 'standby', '#']],
    extensions: [{ exchanges: [{ name: 'events', type: 'topic' }], queues: [{ name: 'history', arguments: { 'x-queue-type': 'stream' } }],
        bindings: [{ source: 'events', destination: 'history', routing_key: '#' }] }],
    subscriptions: [{ queuePattern: '^auto-' }], preserve: ['outside'],
    superseded: [{ source: 'events', destination: 'outside', routing_key: 'old' }]
};

function fixture() {
    return { node, vhost, allowWrites: true,
        contracts: [{ queue: 'readings', type: 'consumer', owner: 'worker' }, { queue: 'outside', type: 'external' },
            { queue: 'standby', type: 'consumer' }, { queue: 'old', type: 'reserve' }],
        topology: { desiredKey: '/approved/alpha', desired: {
            exchanges: [{ name: 'events', type: 'direct' }, { name: 'old.direct' }],
            queues: [{ name: 'old' }, { name: 'outside', durable: false }],
            bindings: [...declarations.superseded, { source: 'events', destination: 'outside', routing_key: 'active' },
                { source: 'events', destination_type: 'exchange', destination: 'mesh' }],
            parameters: [], policies: [{ name: 'keep' }, { name: 'obsolete' }]
        } } };
}

describe('broker queue inventory', () => {
    const plan = compileQueueInventory(declarations);
    const obsolete = { exchanges: ['old.direct'], policies: ['obsolete'] };

    it('preserves other owners and reuses the declared consumer with the new bindings', () => {
        const input = fixture();
        const next = applyQueueInventory(input, plan, obsolete);
        assert.deepEqual(input, fixture());
        assert.deepEqual(applyQueueInventory(next, plan, obsolete), next);
        const { desired } = next.topology;
        assert.deepEqual(desired.exchanges, [{ name: 'events', type: 'direct' }]);
        assert.deepEqual(desired.policies, [{ name: 'keep' }]);
        assert.deepEqual(desired.queues.at(-1), { name: 'outside', durable: false });
        assert.deepEqual(desired.bindings, [...input.topology.desired.bindings.slice(1), ...plan.bindings]);
        assert.deepEqual(next.contracts[0], { node, vhost, queue: 'readings', type: 'consumer', owner: 'worker',
            bindings: [{ source: 'events', key: 'motor.*', arguments: { priority: 1 } }] });
        assert.deepEqual(next.contracts[1], { node, vhost, queue: 'standby', type: 'unclassified', bindings: [] });
        assert.deepEqual(next.contracts.at(-1), input.contracts[1]);
        assert.equal(next.contracts.length, 4);
    });

    it('refuses mixed scopes, overlapping owners and ambiguous declarations', () => {
        for (const change of [{ preserve: ['history'] }, { retireEmpty: ['outside'] }, { unbound: ['missing'] },
            { subscriptions: [{ queuePattern: '^hist' }] }, { subscriptions: [{ queue: 'old' }] },
            { queues: ['readings', 'readings', 'standby'] }, { bindings: [['events', 'missing', '#']] },
            { extensions: [{ bindings: [{ source: 'events', destination: 'missing' }] }] },
            { queues: ['standby', { name: 'readings', vhost: '/other' }] }]) {
            assert.throws(() => { compileQueueInventory({ ...declarations, ...change }); });
        }
        for (const change of [{ vhost: '/' }, { node: 'beta' }, { allowWrites: false }, { topology: {} }]) {
            assert.throws(() => { retireQueueResources({ ...fixture(), ...change }, plan); }, /managed/u);
        }
    });

    it('rejects unrecognized queues, live references and pending retirements', () => {
        const input = fixture();
        const { desired } = input.topology;
        desired.queues.push({ name: 'unexpected' });
        assert.throws(() => { applyQueueInventory(input, plan); }, /conflicts/u);
        desired.queues.pop();
        for (const value of [{ 'src-queue': 'old' }, { 'dest-queue': 'standby' }, { 'dest-exchange-key': 'old' },
            { 'src-exchange': 'old.direct' }, { 'dest-exchange': 'old.direct' }]) {
            desired.parameters = [{ value }];
            assert.throws(() => { applyQueueInventory(input, plan, obsolete); }, /conflicts|referenced/u);
        }
        desired.parameters = [];
        input.topology.bindingFreezes = [{ queue: 'old' }];
        assert.throws(() => { retireQueueResources(input, plan); }, /conflicts/u);
        input.topology.bindingFreezes = [];
        const pair = { queue: 'old', archive: 'archive' };
        input.topology.retirements = [pair];
        assert.throws(() => { retireQueueResources(input, plan); }, /referenced/u);
        const retired = retireQueueResources(input, plan, { retirements: [pair] });
        assert.deepEqual(retired.topology.retirements, []);
        assert.deepEqual(retired.topology.desired.queues, [{ name: 'outside', durable: false }]);
    });
});
