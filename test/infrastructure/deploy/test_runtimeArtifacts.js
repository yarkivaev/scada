import assert from 'node:assert/strict';
import yaml from 'js-yaml';
import * as deploy from '../../../src/infrastructure/deploy/index.js';

describe('declarative application bundle projection', () => {
    it('projects an exact workload command and preserves its remaining arguments', () => {
        const configure = deploy.configuredRuntimeArtifacts;
        assert.equal(typeof configure, 'function');
        const { projectRuntimeManifests } = configure({
            targets: ['test-cell'],
            services: { 'bin/device.js import': 'scanner' }
        });
        const source = 'kind: Deployment\nspec:\n  template:\n    spec:\n      containers:\n        - name: worker\n          command: [node, bin/device.js, import]\n          args: [--once]\n';
        const env = { SCADA_APP_BUNDLE_TARGET: 'test-cell',
            SCADA_CORE_NODE_IMAGE: `registry.example.invalid/runtime@sha256:${'1'.repeat(64)}`,
            SCADA_APP_BUNDLE_URL: 'https://example.invalid/app.tgz',
            SCADA_APP_BUNDLE_SHA256: '2'.repeat(64), SCADA_APP_BUNDLE_TOKEN_SECRET: 'token' };
        assert.equal(projectRuntimeManifests(source, 'test-cell', {}), source);
        const projected = yaml.load(projectRuntimeManifests(source, 'test-cell', env));
        assert.deepEqual(projected.spec.template.spec.containers[0].command, [
            'scada', 'run', '--dsl', '/opt/scada/app/plant/runtime.yaml', '--service', 'scanner', '--', '--once'
        ]);
        assert.equal(projectRuntimeManifests(source.replace('import]', 'other]'), 'test-cell', env), source.replace('import]', 'other]'));
    });

    it('expands named secret keys into the concrete environment contract', () => {
        const expand = deploy.secretEnvironment;
        assert.equal(typeof expand, 'function');
        assert.deepEqual(expand('cell-credentials', { URL: 'connection', TOKEN: { key: 'token', optional: true } }), {
            URL: { valueFrom: { secretKeyRef: { name: 'cell-credentials', key: 'connection' } } },
            TOKEN: { valueFrom: { secretKeyRef: { name: 'cell-credentials', key: 'token', optional: true } } }
        });
    });
});
