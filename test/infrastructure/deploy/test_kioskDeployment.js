import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

describe('declared kiosk deployments', () => {
    it('scopes the address, query, and resourced browser URL to a verified target', async () => {
        const url = new URL('../../../src/infrastructure/management/kiosk/kioskDeployment.js', import.meta.url);
        await readFile(url).catch(() => { assert.fail('no kiosk declaration compiler'); });
        const { default: deployment } = await import(url);
        const resources = [
            { kind: 'ConfigMap', metadata: { name: 'browser-env' }, data: {} },
            { kind: 'DaemonSet', metadata: { name: 'browser' },
                spec: { template: { metadata: { annotations: { 'kubectl.kubernetes.io/restartedAt': 'stale' } } } } }
        ];
        const kiosk = deployment({
            targetPattern: '^cell-([1-2])$', port: '31080', query: '?device=cell{number}',
            workloadLabel: 'cell', urlConfigMap: 'browser-env', browser: 'browser', checksumAnnotation: 'test/checksum'
        }, resources);
        const config = { audioUser: 'viewer', volumePercent: 70, audioCard: 0, debugPort: 9222, url: 'http://localhost:31080/?device=cell{number}' };
        const plan = kiosk.kioskPlan('cell-2', '192.0.2.12', config);
        const [env, browser] = kiosk.kioskObjects(plan);
        assert.equal(env.data.url, 'http://localhost:31080/?device=cell2');
        assert.deepEqual(browser.metadata.labels, { cell: 'cell-2' });
        assert.deepEqual(Object.keys(browser.spec.template.metadata.annotations), ['test/checksum']);
        assert.throws(() => { kiosk.kioskPlan('cell-2', '192.0.2.12', { ...config, url: config.url.replace('localhost', '192.0.2.13') }); },
            /Invalid kiosk HMI URL/u);
    });
});
