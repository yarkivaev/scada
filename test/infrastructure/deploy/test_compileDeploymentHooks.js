import assert from 'node:assert/strict';
import compileDeploymentHooks from '../../../src/infrastructure/deploy/compileDeploymentHooks.js';

describe('declared deployment stage hooks', () => {
    it('executes standard and registered checks in declared order', () => {
        const calls = [];
        const plan = { prerequisites: { permissionJob: 'schema-role' } };
        const declarations = {
            schema: {
                afterReady: [
                    { check: 'job', prerequisite: 'permissionJob' },
                    { check: 'validateAccess' },
                    { check: 'postgresReadiness', workload: 'deployment/reader',
                        fallback: { target: 'store-0', user: 'reader', database: 'metrics' } }
                ]
            }
        };
        const ports = { validateAccess(stage, kube) { kube(['verify', stage.id]); } };
        const hooks = compileDeploymentHooks(declarations, { plan, ports });
        hooks.schema.afterReady({ id: 'schema' }, (args) => { calls.push(args); return ''; });
        assert.deepEqual(calls, [
            ['wait', '--for=condition=complete', 'job/schema-role', '--timeout=300s'],
            ['verify', 'schema'],
            ['get', 'deployment/reader', '--ignore-not-found', '-o', 'name'],
            ['exec', 'store-0', '--', 'pg_isready', '-U', 'reader', '-d', 'metrics']
        ]);
    });

    it('rejects unknown hooks even when a later stage will be skipped', () => {
        assert.throws(() => {
            compileDeploymentHooks({ viewer: { beforeApply: [{ check: 'unregistered' }] } }, { plan: {}, ports: {} });
        }, /Unknown deployment check/u);
    });

    it('skips controlled coverage only when the referenced stage has no control catalog', () => {
        const plan = { stages: [{ id: 'reader' }] };
        const hooks = compileDeploymentHooks({
            reader: { beforeApply: [{ check: 'collectorCoverage', stage: 'reader' }] }
        }, { plan, execute() { assert.fail('no controlled collector to verify'); } });
        hooks.reader.beforeApply({}, () => { assert.fail('no controlled collector to verify'); });
        assert.throws(() => {
            compileDeploymentHooks({
                reader: { beforeApply: [{ check: 'collectorCoverage', stage: 'missing' }] }
            }, { plan }).reader.beforeApply();
        }, /Unknown deployment stage/u);
    });
});
