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
    it('requires a controller for managed service starts and rejects independent manifests', async () => {
        const assignmentSource = 'controlPlane';
        const env = { COLLECTOR_CONTROL_ENDPOINTS: 'https://control.invalid:2379' };
        const registry = () => { return new Map(); };
        let started = 0;
        async function run() { started += 1; }
        await assert.rejects(launchCollectorCommand([], { assignmentSource, registry, env: {}, run }), /control endpoints/u);
        await assert.rejects(launchCollectorCommand(['snapshot.json'], { assignmentSource, registry, env, run }), /independent assignment/u);
        await assert.rejects(launchCollectorCommand([], {
            assignmentSource, registry, env: { ...env, COLLECTOR_MANIFEST: '{}' }, run
        }), /independent assignment/u);
        assert.equal(started, 0);
        await launchCollectorCommand([], { assignmentSource, registry, env, run });
        assert.equal(started, 1);
    });
    it('keeps explicitly selected named jobs available without a controller', async () => {
        const assignmentSource = 'controlPlane';
        const named = ['--dsl', 'fixture.yaml', '--task', 'meter-a'];
        let ran = false;
        const launch = {
            assignmentSource,
            env: {},
            registry() { return new Map(); },
            manifest(options) { assert.deepEqual(options.tasks, ['meter-a']); return { assignments: [] }; },
            async run() { ran = true; }
        };
        await assert.rejects(launchCollectorCommand(['--dsl', 'fixture.yaml', '--cluster', 'unit-1'], launch), /named task/u);
        await assert.rejects(launchCollectorCommand(named, {
            ...launch, env: { COLLECTOR_CONTROL_ENDPOINTS: 'https://control.invalid:2379' }
        }), /combine.*controller/iu);
        await launchCollectorCommand(named, launch);
        assert.equal(ran, true);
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
