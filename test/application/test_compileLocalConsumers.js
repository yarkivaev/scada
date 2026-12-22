import assert from 'node:assert/strict';
import compileLocalConsumers from '../../src/application/deploy/compileLocalConsumers.js';

const document = {
    objectOwners: { 'works/cells/unit-1': 'site-1', 'works/lines/line-1': 'site-2' },
    controlPlane: { localConsumers: {
        objectOwnerPrefix: 'works/cells/',
        bindings: { queue: { $ref: 'app.queue' }, enabled: { $ref: 'app.enabled' } },
        batchDefaults: { limit: 25, interval: 3 },
        consumers: [
            { id: 'ingest', batchTarget: 'options', spec: { adapter: 'ingest', queue: { $ref: 'queue' },
                topic: 'metrics/{{device}}/#', options: { limit: 40 }, secret: { $secret: 'TOKEN' } } },
            { id: 'extra', when: 'enabled', spec: { adapter: 'other', machine: { $ref: 'machine' } } }
        ]
    } }
};

describe('compileLocalConsumers', () => {
    it('renders only on the object owner and preserves explicit values and secret references', () => {
        const app = { queue: 'measurements', enabled: false };
        const options = { generation: 7, bindings({ path }) {
            assert.equal(path, 'works/cells/unit-1');
            return { device: 'device-1' };
        } };
        assert.deepEqual(compileLocalConsumers(document, { id: 'site-1' }, app, options), [{
            taskId: 'site-1/ingest', specVersion: 1, generation: 7,
            spec: { adapter: 'ingest', queue: 'measurements', topic: 'metrics/device-1/#',
                options: { limit: 40, interval: 3 }, secret: { $secret: 'TOKEN' }, delivery: 'durable' }
        }]);
        assert.deepEqual(compileLocalConsumers(document, { id: 'site-2' }, app, options), []);
    });

    it('enables conditional tasks and retains their identity when deployment settings change', () => {
        const server = { id: 'site-1' };
        const options = { bindings() { return { device: 'device-1' }; }, validate({ enabled }) { assert.equal(enabled, true); } };
        const tasks = compileLocalConsumers(document, server, { queue: 'another', enabled: true }, options);
        assert.deepEqual(tasks.map(({ taskId }) => { return taskId; }), ['site-1/ingest', 'site-1/extra']);
        assert.equal(tasks[1].spec.machine, 'unit-1');
    });

    it('rejects ambiguous ownership and duplicate consumer identities', () => {
        const invalid = structuredClone(document);
        invalid.objectOwners['works/cells/unit-2'] = 'site-1';
        assert.throws(() => { compileLocalConsumers(invalid, { id: 'site-1' }, {}); }, /multiple objects/u);
        invalid.objectOwners['works/cells/unit-2'] = 'site-2';
        invalid.controlPlane.localConsumers.consumers[1].id = 'ingest';
        assert.throws(() => { compileLocalConsumers(invalid, { id: 'site-1' }, {}); }, /duplicate consumer/u);
    });
});
