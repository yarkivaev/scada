import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

describe('collector chart deployment', () => {
    it('validates the target before loading or discovering configuration', async () => {
        const url = new URL('../../../src/infrastructure/deploy/collectorChartPlan.js', import.meta.url);
        await readFile(url).catch(() => { assert.fail('missing collector chart compiler'); });
        const { default: compile } = await import(url);
        const policy = { targets: ['cell-1'], targetError: 'Unknown collector target' };
        const ports = { read() { assert.fail('invalid target opened configuration'); } };
        assert.throws(() => { compile('central', null, null, policy, ports); }, /Unknown collector target/u);
    });
});
