import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

describe('deployment recovery declarations', () => {
    async function recovery() {
        const url = new URL('../../../src/infrastructure/deploy/deploymentRecovery.js', import.meta.url);
        await readFile(url).catch(() => { assert.fail('no deployment recovery compiler'); });
        return (await import(url)).default;
    }

    it('renders declared claims from the selected release while remaining offline', async () => {
        const build = await recovery();
        const plan = { namespace: 'cells', stages: [{ id: 'database', values: { postgres: { storageClass: 'local', storage: '1Gi' } } }] };
        const policy = { namespaces: ['cells'], storageStage: 'database', claims: { 'cell-data': 'postgres' }, credentials: [] };
        const runtime = build({ policy, planFor() { return plan; }, objects() { return []; } });
        assert.deepEqual(runtime.prepare('cell', 'render'), [
            { apiVersion: 'v1', kind: 'Namespace', metadata: { name: 'cells' } },
            { apiVersion: 'v1', kind: 'PersistentVolumeClaim', metadata: { name: 'cell-data', namespace: 'cells' },
                spec: { accessModes: ['ReadWriteOnce'], storageClassName: 'local', resources: { requests: { storage: '1Gi' } } } }
        ]);
    });
});
