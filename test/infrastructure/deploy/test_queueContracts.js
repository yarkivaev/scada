import assert from 'node:assert/strict';

describe('queue topology contracts', () => {
    const scope = (node) => {return {
        node, vhost: '/',
        queues: [{ name: 'events' }, { name: 'retained' }],
        bindings: [{ source: 'telemetry', destination: 'events', destination_type: 'queue', routing_key: 'meter.#' }]
    }};
    const identity = (node, queue = 'events') => {return { node, vhost: '/', queue }};
    const consumer = { ...identity('b'), type: 'consumer', owner: 'archive' };
    const shovel = { ...identity('a'), type: 'shovel', owner: 'replication', shovel: 'to-b', target: identity('b') };

    it('compiles same-named queues independently and keeps unclassified queues visible', async () => {
        const { default: compile } = await import('../../../src/infrastructure/deploy/highAvailability/queueContracts.js');
        const contracts = compile({ definitions: [scope('a'), scope('b')], placements: [shovel, consumer] });
        assert.deepEqual(contracts.map(({ node, queue, type }) => {return [node, queue, type]}), [
            ['a', 'events', 'shovel'], ['a', 'retained', 'unclassified'],
            ['b', 'events', 'consumer'], ['b', 'retained', 'unclassified']
        ]);
        assert.deepEqual(contracts[0].bindings, [{ source: 'telemetry', key: 'meter.#', arguments: {} }]);
    });

    it('rejects conflicting owners, unknown targets and shovel cycles', async () => {
        const { default: compile } = await import('../../../src/infrastructure/deploy/highAvailability/queueContracts.js');
        const definitions = [scope('a'), scope('b')];
        assert.throws(() => {return compile({ definitions, placements: [shovel, consumer, { ...consumer, owner: 'other' }] })}, /duplicate/iu);
        assert.throws(() => {return compile({ definitions, placements: [shovel] })}, /terminal/iu);
        assert.throws(() => {return compile({ definitions, placements: [shovel, { ...consumer, type: 'shovel', shovel: 'to-a', target: identity('a') }] })}, /cycle/iu);
    });

    it('requires a bounded, recoverable reserve', async () => {
        const { default: compile } = await import('../../../src/infrastructure/deploy/highAvailability/queueContracts.js');
        const reservation = { ...identity('a', 'retained'), owner: 'operations', recovery: 'restore archive', onLimit: 'degrade' };
        assert.throws(() => {return compile({ definitions: [scope('a')], retention: [reservation] })}, /limit/iu);
        const contracts = compile({ definitions: [scope('a')], retention: [{ ...reservation, maxBytes: 4096 }] });
        assert.equal(contracts[1].type, 'reserve');
        assert.equal(contracts[1].maxBytes, 4096);
    });
});
