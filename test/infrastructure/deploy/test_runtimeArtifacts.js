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

    it('launches named runtime declarations without matching the legacy image command', () => {
        const { projectRuntimeManifests } = deploy.configuredRuntimeArtifacts({
            application: {
                artifacts: { targets: ['test-cell'] },
                services: { scanner: { driver: 'cell/scanner' } },
                jobs: { prune: { driver: 'core/prune' } }
            }
        });
        const manifest = { kind: 'CronJob', metadata: { annotations: {
            'scada.io/runtime': JSON.stringify({ worker: { service: 'scanner', args: ['--once'] }, clean: { job: 'prune' } })
        } }, spec: { jobTemplate: { spec: { template: { spec: { containers: [
            { name: 'worker', image: 'legacy', command: ['node', 'not-a-declared-launcher.js'], args: ['--old'] },
            { name: 'clean', image: 'legacy', command: ['sh', '-c', 'old maintenance'] },
            { name: 'sidecar', image: 'legacy', command: ['node', 'bin/scanner.js'] }
        ] } } } } } };
        const env = { SCADA_APP_BUNDLE_TARGET: 'test-cell',
            SCADA_CORE_NODE_IMAGE: `registry.example.invalid/runtime@sha256:${'1'.repeat(64)}`,
            SCADA_APP_BUNDLE_URL: 'https://example.invalid/app.tgz',
            SCADA_APP_BUNDLE_SHA256: '2'.repeat(64), SCADA_APP_BUNDLE_TOKEN_SECRET: 'token' };
        const output = yaml.load(projectRuntimeManifests(yaml.dump(manifest), 'test-cell', env));
        const [worker, clean, sidecar] = output.spec.jobTemplate.spec.template.spec.containers;
        assert.deepEqual(worker.command, ['scada', 'run', '--dsl', '/opt/scada/app/plant/runtime.yaml', '--service', 'scanner', '--', '--once']);
        assert.deepEqual(clean.command, ['scada', 'run', '--dsl', '/opt/scada/app/plant/runtime.yaml', '--job', 'prune']);
        assert.equal(worker.args, undefined);
        assert.equal(output.metadata.annotations?.['scada.io/runtime'], undefined);
        assert.deepEqual(sidecar, manifest.spec.jobTemplate.spec.template.spec.containers[2]);
    });

    it('mounts a JVM profile in the classpath when only the profile is declared', () => {
        const { projectRuntimeManifests } = deploy.configuredRuntimeArtifacts({
            application: { artifacts: { targets: ['test-cell'], jvmRuntime: { profile: 'example.Profile' } } }
        });
        const input = { kind: 'Deployment', metadata: { annotations: { 'scada.io/runtime': '{"worker":{"jvm":true}}' } },
            spec: { template: { spec: { containers: [{ name: 'worker', image: 'legacy' }] } } } };
        const env = { SCADA_APP_BUNDLE_TARGET: 'test-cell',
            SCADA_CORE_NODE_IMAGE: `registry.example.invalid/node@sha256:${'1'.repeat(64)}`,
            SCADA_CORE_JVM_IMAGE: `registry.example.invalid/jvm@sha256:${'3'.repeat(64)}`,
            SCADA_APP_BUNDLE_URL: 'https://example.invalid/app.tgz',
            SCADA_APP_BUNDLE_SHA256: '2'.repeat(64), SCADA_APP_BUNDLE_TOKEN_SECRET: 'token' };
        const output = yaml.load(projectRuntimeManifests(yaml.dump(input), 'test-cell', env));
        const [worker] = output.spec.template.spec.containers;
        assert.match(worker.command[2], /:\/app\/profile\/\*$/u);
        assert.equal(worker.volumeMounts[0].mountPath, '/app/profile/profile.jar');
        assert.equal(worker.volumeMounts[0].subPath, 'profile.jar');
    });

    it('infers conventional launchers only for services and jobs declared in the application', () => {
        const { projectRuntimeManifests } = deploy.configuredRuntimeArtifacts({
            application: {
                artifacts: { targets: ['test-cell'] },
                services: { scanner: { driver: 'cell/scanner' } },
                jobs: { prune: { driver: 'core/prune' } }
            }
        });
        const input = { kind: 'Deployment', spec: { template: { spec: { containers: [
            { name: 'worker', image: 'legacy', command: ['node', 'bin/scanner.js'], args: ['--once'] },
            { name: 'cleanup', image: 'legacy', command: ['node', 'bin/prune.js'] },
            { name: 'sidecar', image: 'legacy', command: ['node', 'other/bin/scanner.js'] }
        ] } } } };
        const env = { SCADA_APP_BUNDLE_TARGET: 'test-cell',
            SCADA_CORE_NODE_IMAGE: `registry.example.invalid/runtime@sha256:${'1'.repeat(64)}`,
            SCADA_APP_BUNDLE_URL: 'https://example.invalid/app.tgz',
            SCADA_APP_BUNDLE_SHA256: '2'.repeat(64), SCADA_APP_BUNDLE_TOKEN_SECRET: 'token' };
        const projected = yaml.load(projectRuntimeManifests(yaml.dump(input), 'test-cell', env));
        const [worker, clean, sidecar] = projected.spec.template.spec.containers;
        assert.deepEqual(worker.command.slice(-4), ['--service', 'scanner', '--', '--once']);
        assert.deepEqual(clean.command.slice(-2), ['--job', 'prune']);
        assert.deepEqual(sidecar, input.spec.template.spec.containers[2]);
    });

    it('prefers an explicit job launcher over an inferred service launcher for the same command', () => {
        const { projectRuntimeManifests } = deploy.configuredRuntimeArtifacts({
            application: {
                artifacts: { targets: ['test-cell'], jobs: { 'bin/scanner.js': 'prune' } },
                services: { scanner: { driver: 'cell/scanner' } },
                jobs: { prune: { driver: 'core/prune' } }
            }
        });
        const input = 'kind: Deployment\nspec:\n  template:\n    spec:\n      containers:\n        - name: worker\n          command: [node, bin/scanner.js]\n';
        const env = { SCADA_APP_BUNDLE_TARGET: 'test-cell',
            SCADA_CORE_NODE_IMAGE: `registry.example.invalid/runtime@sha256:${'1'.repeat(64)}`,
            SCADA_APP_BUNDLE_URL: 'https://example.invalid/app.tgz',
            SCADA_APP_BUNDLE_SHA256: '2'.repeat(64), SCADA_APP_BUNDLE_TOKEN_SECRET: 'token' };
        const output = yaml.load(projectRuntimeManifests(input, 'test-cell', env));
        assert.deepEqual(output.spec.template.spec.containers[0].command.slice(-2), ['--job', 'prune']);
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
