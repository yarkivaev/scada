import assert from 'node:assert/strict';
import { compileCollectorTasks } from '../../src/infrastructure/deploy/index.js';

describe('compileCollectorTasks', () => {
    it('assigns a stable identity independent of deployment generation and supports explicit identities', () => {
        const ports = { describe: ({ name }) => { return { adapter: 'reader', name }; }, identity: ({ name }) => { return name; } };
        const [first] = compileCollectorTasks([{ name: 'line-a' }], ports);
        const [second] = compileCollectorTasks([{ name: 'line-a' }], ports, 17);
        assert.equal(first.taskId, second.taskId);
        assert.equal(second.generation, 17);
        assert.equal(compileCollectorTasks({ collectorTasks: [{ taskId: 'line-a', spec: { adapter: 'reader' } }] }, ports)[0].taskId, 'line-a');
        assert.throws(() => {
            compileCollectorTasks({ collectorTasks: [{ taskId: 'line-a', spec: { adapter: 'reader' } }, { taskId: 'line-a', spec: { adapter: 'reader' } }] }, ports);
        }, /duplicate/u);
    });
});
