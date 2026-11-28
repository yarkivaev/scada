import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';

describe('MDMesh server release policy', () => {
    it('requires a separate database and identity namespace before returning a plan', async () => {
        const url = new URL('../../../src/infrastructure/mdmesh/mdmeshServerRelease.js', import.meta.url);
        await readFile(url).catch(() => { assert.fail('missing MDMesh server release compiler'); });
        const { default: compile } = await import(url);
        const policy = { namespace: 'viewer', fieldManager: 'deployment', chart: 'charts/viewer', release: 'viewer-{{target}}', authenticationProvider: 'authelia' };
        const image = `registry.test/app@sha256:${'a'.repeat(64)}`;
        const configuration = { baseUrl: 'https://dashboard.test', serverImage: image, webImage: image, supervisorImage: image,
            secret: 'viewer-auth', pullSecret: 'registry', postgresHost: 'sql.data.svc.cluster.local', postgresNamespace: 'data',
            authentication: { provider: 'authelia', namespace: 'identity', portalUrl: 'https://login.test' } };
        const catalog = { namespace: 'viewer', devices: [] };
        assert.equal(compile('cell', catalog, configuration, policy).release, 'viewer-cell');
        assert.throws(() => { compile('cell', catalog, { ...configuration, postgresHost: 'sql.viewer.svc.cluster.local', postgresNamespace: 'viewer' }, policy); },
            /database must use a cluster Service outside its namespace/u);
        assert.throws(() => { compile('cell', catalog, { ...configuration, authentication: { ...configuration.authentication, namespace: 'viewer' } }, policy); },
            /authentication must remain outside/u);
    });
});
