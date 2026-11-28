import assert from 'node:assert/strict';
import { controlPlaneConfiguration } from '../../src/infrastructure/deploy/index.js';

const raw = { nodes: [{ id: 'cell-a', voter: true, capacity: 1, address: 'localhost' },
    { id: 'cell-b', voter: false, capacity: 2, address: 'host-b' }],
brokerService: { nodePort: 5672 }, version: 1, writerEpoch: 2, defaultCopies: 2 };

const policy = { voterCount: 1, requiredVoters: ['cell-a'], nodePattern: '^cell-[a-z]+$', addressApi: 'management', brokerApi: 'queue' };

describe('controlPlaneConfiguration', () => {
    it('resolves declared API kinds and derives a broker address with supplied placement constraints', () => {
        const { nodes, receiverMigrationsMode } = controlPlaneConfiguration(raw, [{ id: 'cell-a', api: [
            { id: 'management', url: 'http://cell-a.local:8080/' }, { id: 'queue', url: 'amqp://relay:5672' }
        ] }], policy);
        assert.deepEqual(nodes.map(({ address, brokerEndpoint }) => { return [address, brokerEndpoint]; }),
            [['cell-a.local', 'amqp://relay:5672'], ['host-b', 'amqp://host-b:5672']]);
        assert.equal(receiverMigrationsMode, 'verify');
        assert.throws(() => { controlPlaneConfiguration(raw, [], { ...policy, requiredVoters: ['cell-b'] }); }, /membership/u);
    });
});
