import assert from 'node:assert/strict';
import { appendReplicaTopology, replicaShovels } from '../../../src/infrastructure/deploy/brokerReplicaTopology.js';

const pair = {
    leader: 'primary',
    standby: 'secondary',
    brokers: { primary: 'amqp://primary.example:5672', secondary: 'amqps://operator:pass@secondary.example:5671' },
    blocked: 'amqp://archive.example:5672',
    reconnectDelay: 30
};
const stream = { name: 'copy-cell', queue: 'cell.records', restore: { exchange: 'cell.restore' } };

describe('broker replica topology', () => {
    it('constructs directed outboxes and restores via an exchange preserving routing keys', () => {
        const [forward, reverse] = replicaShovels({ ...pair, streams: [{ ...stream, forwardOutbox: true }] });
        assert.deepEqual([forward.name, reverse.name], ['copy-cell-to-secondary', 'copy-cell-to-primary']);
        assert.equal(forward.value['src-uri'], 'amqp://guest:guest@primary.example:5672');
        assert.equal(forward.value['dest-uri'], pair.brokers.secondary);
        assert.equal(forward.value['dest-queue'], forward.value['src-queue']);
        assert.equal(reverse.value['dest-exchange'], 'cell.restore');
        assert.equal(Object.hasOwn(reverse.value, 'dest-queue'), false);
        assert.equal(reverse.value['dest-publish-properties'].delivery_mode, 2);
    });

    it('refuses a blocked endpoint in either direction', () => {
        const brokers = { ...pair.brokers, secondary: pair.blocked };
        assert.throws(() => { replicaShovels({ ...pair, brokers, streams: [stream] }); }, /blocked broker/u);
    });

    it('adds landing and source queues without redeclaring existing resources', () => {
        const original = { name: 'cell.source', vhost: '/', type: 'topic', durable: true };
        const result = { queues: [], exchanges: [original], bindings: [], parameters: [] };
        const [shovel] = replicaShovels({ ...pair, streams: [stream] });
        assert.equal(appendReplicaTopology(result, {
            landings: [{ exchange: 'cell.source', queue: 'cell.restore', keys: ['#'] }],
            copies: [{ shovel, source: 'cell.live', keys: ['part.#'] }]
        }), result);
        assert.deepEqual(result.exchanges, [original]);
        assert.deepEqual(result.bindings.map(({ source, destination, routing_key: key }) => {
            return [source, destination, key];
        }), [['cell.source', 'cell.restore', '#'], ['cell.live', 'cell.records.to-secondary', 'part.#']]);
        assert.deepEqual(result.queues.map(({ name }) => { return name; }), ['cell.restore', 'cell.records.to-secondary']);
        assert.deepEqual(result.parameters, [shovel]);
    });
});
