import assert from 'node:assert/strict';
import buildDeploymentStages from '../../../src/infrastructure/deploy/buildDeploymentStages.js';

describe('declared release stages', () => {
    it('builds ordered stages from common defaults and application bindings', () => {
        const result = buildDeploymentStages([
            { id: 'storage', workloads: ['statefulset/store'] },
            { id: 'viewer', release: 'edge-viewer', namespace: 'kiosk', inheritValues: false, workloads: [] },
            { id: 'optional', workloads: [] }
        ], { common: { release: 'cell', chart: 'charts/site', namespace: 'site' }, defaults: { image: 'fixture' }, ports: {
            storage() { return { values: { site: false }, catalog: { version: 1 } }; },
            viewer() { return { values: { port: 80 } }; },
            optional() { return null; }
        } });
        assert.deepEqual(result, [{
            id: 'storage', release: 'cell', chart: 'charts/site', namespace: 'site', catalog: { version: 1 },
            workloads: ['statefulset/store'], values: { image: 'fixture', site: false }
        }, { id: 'viewer', release: 'edge-viewer', chart: 'charts/site', namespace: 'kiosk', workloads: [], values: { port: 80 } }]);
    });

    it('rejects duplicate and unknown bindings before calling any port', () => {
        const ports = { viewer() { assert.fail('malformed declaration partially built the plan'); } };
        assert.throws(() => {
            buildDeploymentStages([{ id: 'viewer' }, { id: 'viewer' }], { ports });
        }, /Duplicate deployment stage/u);
        assert.throws(() => {
            buildDeploymentStages([{ id: 'viewer' }, { id: 'missing' }], { ports });
        }, /Unknown deployment stage binding/u);
    });
});
