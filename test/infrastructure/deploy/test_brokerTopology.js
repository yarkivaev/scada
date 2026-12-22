import assert from 'node:assert/strict';
import {
    appendBrokerResources, attachBrokerMesh, brokerEndpoint, brokerOutboxes, brokerPeerOutboxes,
    brokerShovel, brokerStreamBindings
} from '../../../src/infrastructure/deploy/brokerTopology.js';
import rabbitmqDefinitions from '../../../src/infrastructure/messaging/rabbitmq/definitions.js';

describe('broker topology projection', function() {
    it('uses the declared broker identity and a configured fallback port', function() {
        const document = { servers: [{ id: 'alpha', api: [{ id: 'amqp', url: 'amqp://reader@alpha.example:5672/' }] },
            { id: 'beta', api: [{ id: 'http', url: 'https://beta.example:8080/status' }] }] };
        const options = { service: 'amqp', fallbackService: 'http', fallbackPort: 31372, identity: { username: 'relay', password: 'credential' } };
        assert.equal(brokerEndpoint(document, 'alpha', options), 'amqp://reader@alpha.example:5672');
        assert.equal(brokerEndpoint(document, 'beta', options), 'amqp://relay:credential@beta.example:31372');
        assert.throws(() => { brokerEndpoint(document, 'absent', options); }, /absent/u);
    });

    it('narrows a partial family subscription and coalesces peer bindings', function() {
        const routes = [
            { name: 'blue', family: 'sample', peer: 'mirror', keys: ['sample.blue'] },
            { name: 'red', family: 'sample', peer: 'mirror', keys: ['sample.red', 'sample.blue'] },
            { name: 'yellow', family: 'event', keys: ['event.yellow'] }
        ];
        const partial = new Set(['blue', 'yellow']);
        assert.deepEqual(brokerStreamBindings(routes, partial), ['sample.blue', 'event.#']);
        const all = new Set(['blue', 'red', 'yellow']);
        assert.deepEqual(brokerStreamBindings(routes, all), ['sample.#', 'event.#']);
        assert.deepEqual(brokerPeerOutboxes('beta', routes, all, (group, peer) => {
            return { exchange: 'plant.samples', queue: `${peer}.${group}` };
        }), [{ exchange: 'plant.samples', queue: 'beta.mirror', keys: ['sample.blue', 'sample.red'] }]);
    });

    it('builds exchange and queue forwarders using an explicit connection policy', function() {
        const options = { sourceUri: 'amqp://alpha.example:5672', destinationUri: 'amqp://archive.example:5672', reconnectDelay: 15,
            exchange(family) { return `plant.${family}`; }, destination: 'archive' };
        const outboxes = brokerOutboxes([{ family: 'empty', keys: [] }, { family: 'status_events', keys: ['status.ready'] }], options);
        assert.equal(outboxes.length, 1);
        const result = rabbitmqDefinitions({ vhost: 'production', exchanges: ['plant.status_events'], outboxes });
        const [parameter] = result.parameters;
        assert.equal(parameter.name, 'status-events-to-archive');
        assert.equal(parameter.value['dest-exchange'], 'plant.status_events');
        const shovel = brokerShovel({ ...options, exchange: undefined, name: 'work-to-beta', vhost: 'production',
            queue: 'work.outbox', destinationQueue: 'work.ingest' });
        assert.equal(shovel.value['dest-queue'], 'work.ingest');
        assert.equal(shovel.value['dest-publish-properties'].delivery_mode, 2);
    });

    it('adds mesh definitions in declared peer order while retaining existing resources and restricting a queue', function() {
        const result = rabbitmqDefinitions({ vhost: '/', exchanges: ['sample'], queues: ['local'],
            bindings: [{ source: 'sample', destination: 'local', key: '#' }] });
        appendBrokerResources(result, { exchanges: ['sample', 'bridge'], bindings: [
            { source: 'sample', destination: 'bridge', type: 'exchange', key: '#' }
        ] });
        const document = { servers: [{ id: 'alpha' }, { id: 'beta' }, { id: 'gamma' }] };
        attachBrokerMesh(document, 'alpha', result, { peers: ['alpha', 'gamma', 'beta'], restrict: { queue: 'local', keys: { '#': 'alpha.#' } },
            endpoint(_document, id) { return `amqp://${id}.example`; },
            federation(_node, endpoints) {
                assert.deepEqual(Object.keys(endpoints), ['alpha', 'gamma', 'beta']);
                return { queues: [{ name: 'local' }, { name: 'mesh' }], exchanges: [{ name: 'bridge' }] };
            } });
        assert.deepEqual(result.exchanges.map(({ name }) => { return name; }), ['sample', 'bridge']);
        assert.deepEqual(result.queues.map(({ name }) => { return name; }), ['local', 'mesh']);
        assert.deepEqual(result.bindings.map(({ routing_key: key }) => { return key; }), ['alpha.#', '#']);
    });
});
