import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

describe('managed deployment actions', () => {
    it('renders only the application release and routes declared operations without Helm', async () => {
        const url = new URL('../../../src/infrastructure/deploy/executeManagedDeployment.js', import.meta.url);
        await readFile(url).catch(() => { assert.fail('missing managed deployment runner'); });
        const { default: run } = await import(url);
        const plan = { context: 'cell', namespace: 'viewer', chart: 'charts/viewer', release: 'viewer', fieldManager: 'viewer',
            values: { secret: 'credentials' } };
        function planFor() { return plan; }
        const policy = { release: { prerequisites: ['secret/{{values.secret}}'], workloads: [] },
            operations: { status: 'inspect' } };
        const calls = [];
        function execute(program, args) { calls.push([program, ...args]); return 'rendered'; }
        function operate(action, selected, _kube, device) { return [action, selected.context, device]; }
        assert.equal(run(planFor, policy, 'render', { chartRoot: '/', execute, operate }), 'rendered');
        assert.deepEqual(calls.map(([program]) => { return program; }), ['helm']);
        assert.deepEqual(run(planFor, policy, 'status', { chartRoot: '/', execute, operate, device: 'panel-3' }),
            ['inspect', 'cell', 'panel-3']);
        assert.equal(calls.length, 1);
        assert.throws(() => { run(planFor, policy, 'anything', { chartRoot: '/', execute }); }, /Unknown deployment action/u);
    });
});
