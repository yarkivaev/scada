import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

describe('MDMesh credential bootstrap policy', () => {
    it('requires a delegated registry token and preserves existing credentials', async () => {
        const url = new URL('../../../src/infrastructure/mdmesh/bootstrapMdmeshCredentials.js', import.meta.url);
        await readFile(url).catch(() => { assert.fail('missing MDMesh credential bootstrap'); });
        const { default: bootstrap } = await import(url);
        const root = await mkdtemp(path.join(tmpdir(), 'mdmesh-credentials-'));
        const file = path.join(root, 'registry.json');
        const project = 'registry.test/cell/dashboard';
        const plan = { namespace: 'viewer', values: { secret: 'viewer-auth', pullSecret: 'registry', admin: { password: 'fixture' } } };
        const policy = { fieldManager: 'viewer-bootstrap', registryRepositories: [project], registryIdentityPattern: '^viewer-[0-9]+:.+$' };
        const items = new Map();
        function kube(args, input) {
            if (args[0] === 'get') { return items.has(args[2]) ? args[2] : ''; }
            const object = JSON.parse(input);
            items.set(object.metadata.name, object);
            return '';
        }
        async function registryAuth(login) {
            await writeFile(file, JSON.stringify({ auths: { [project]: { auth: Buffer.from(login).toString('base64') } } }));
        }
        try {
            await registryAuth('root:password');
            assert.throws(() => { bootstrap(plan, kube, policy, file); }, /project-scoped deploy tokens/u);
            const preserved = items.get('viewer-auth');
            await registryAuth('viewer-12:token');
            assert.deepEqual(bootstrap(plan, kube, policy, file), { namespace: 'viewer', credentialSecret: 'viewer-auth' });
            assert.equal(items.get('viewer-auth'), preserved);
        } finally {
            await rm(root, { recursive: true, force: true });
        }
    });
});
