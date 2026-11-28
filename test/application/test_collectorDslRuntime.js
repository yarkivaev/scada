import assert from 'node:assert/strict';
import { collectorDslManifest, collectorOptions, controlDeliveryEnvironment, launchCollectorCommand } from '../../src/application/runtime/index.js';

describe('collector DSL runtime', () => {
    it('reloads the declared generation and retires jobs after a document rollout', () => {
        const first = { generation: 3, collectorTasks: [{ taskId: 'meter-a', spec: { adapter: 'reader', delivery: 'durable', source: 'line-a' } }] };
        const options = collectorOptions(['--dsl', 'fixture.yaml', '--task', 'meter-a']);
        let document = first;
        const read = collectorDslManifest({ read() { return document; } });
        const manifest = read(options);
        assert.equal(manifest.assignments[0].generation, 3);
        assert.match(manifest.assignments[0].spec.compatibilityKey, /^[a-f0-9]{64}$/u);
        document = { generation: 4, collectorTasks: [] };
        assert.deepEqual(read(options, { tasks: [{ taskId: 'meter-a', generation: 3, state: 'running' }] }).removals,
            [{ taskId: 'meter-a', generation: 4 }]);
    });
    it('applies endpoint changes to authorized broker credentials only', () => {
        const env = { AMQP_URL_CELL_A: 'amqps://reader:secret@old.invalid/archive',
            COLLECTOR_BROKER_ENDPOINTS: JSON.stringify({ AMQP_URL_CELL_A: 'amqp://relay.invalid:5673' }) };
        controlDeliveryEnvironment(env, { secretPrefix: 'AMQP_URL_CELL_' });
        assert.equal(env.AMQP_URL_CELL_A, 'amqp://reader:secret@relay.invalid:5673/archive');
        assert.throws(() => { controlDeliveryEnvironment(env, { secretPrefix: 'AMQP_URL_OTHER_' }); }, /credential Secret/u);
    });
    it('uses explicit positional arguments when launched by another executable', async () => {
        const argv = ['snapshot.json'];
        const registry = new Map();
        let selected;
        await launchCollectorCommand(argv, {
            registry() { return registry; },
            env: {},
            async run(options) { selected = options; }
        });
        assert.deepEqual(selected.argv, argv);
        assert.equal(selected.registry, registry);
    });
});
