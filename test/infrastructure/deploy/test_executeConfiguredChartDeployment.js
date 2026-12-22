import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

describe('configured chart deployments', () => {
    it('projects bootstrap overrides only into the selected release after live preflight', async () => {
        const url = new URL('../../../src/infrastructure/deploy/executeConfiguredChartDeployment.js', import.meta.url);
        await readFile(url).catch(() => { assert.fail('missing configured chart deployment runner'); });
        const { default: run } = await import(url);
        const policy = { actionOverrides: { bootstrap: { action: 'apply', set: { 'service.enabled': false }, remove: ['reader'], retirements: [] } },
            fieldManager: 'cell', prerequisites: [{ resources: ['secret/{{values.registry}}'] }], workloads: [] };
        const plan = { context: 'cell-1', namespace: 'edge', chart: 'charts/readers', release: 'cell',
            nodeAddress: '192.0.2.1', values: { registry: 'pull', service: { enabled: true }, reader: {} } };
        const calls = [];
        function execute(program, args, options) {
            calls.push([program, args, options]);
            if (args.includes('nodes')) { return JSON.stringify({ items: [{ status: { addresses: [{ type: 'InternalIP', address: '192.0.2.1' }] } }] }); }
            return '';
        }
        run(policy, 'bootstrap', { create() { return { plan }; }, execute, chartRoot: '/',
            preflight(current) { assert.equal(current.values.service.enabled, true); } });
        const render = calls.find(([program, args]) => { return program === 'helm' && args[0] === 'template'; });
        assert.deepEqual(JSON.parse(render[2].input), { registry: 'pull', service: { enabled: false } });
        assert.equal(calls.filter(([, args]) => { return args.includes('secret/pull'); }).length, 1);
    });
});
