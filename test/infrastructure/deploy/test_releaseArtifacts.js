import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { branchRevision, checkoutRevision, downloadReleaseArtifact, stableImageTag, tagRevision } from '../../../src/infrastructure/deploy/ci/releaseArtifacts.js';

describe('release artifact helpers', () => {
    it('accepts only an exact repository and stable version', () => {
        assert.equal(stableImageTag('registry.example/demo/controller:1.2.3', 'registry.example/demo/controller', 'v'), 'v1.2.3');
        assert.throws(() => { return stableImageTag('registry.example/demo/controller:1.2.3-rc.1', 'registry.example/demo/controller'); });
        assert.throws(() => { return stableImageTag('registry.example/demo/other:1.2.3', 'registry.example/demo/controller'); });
    });

    it('fetches the current remote branch and dereferences an annotated tag', () => {
        const directory = mkdtempSync(path.join(tmpdir(), 'release-repository-'));
        function git(...args) {
            return execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
        }
        try {
            git('init', '-q', '-b', 'candidate');
            git('config', 'user.email', 'release@example.test');
            git('config', 'user.name', 'Release Fixture');
            git('commit', '--quiet', '--allow-empty', '-m', 'first');
            const tagged = checkoutRevision(directory);
            git('tag', '-a', 'v1.2.3', '-m', 'fixture tag');
            git('commit', '--quiet', '--allow-empty', '-m', 'next');
            const current = checkoutRevision(directory);
            assert.notEqual(tagged, current);
            assert.equal(branchRevision(directory, 'candidate', directory), current);
            assert.equal(tagRevision(directory, 'v1.2.3', directory), tagged);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('downloads the requested artifact and rejects redirects', async () => {
        const server = createServer((request, response) => {
            if (request.url === '/redirect') {
                response.writeHead(302, { Location: '/artifact' }).end();
                return;
            }
            response.end(request.headers['example-token']);
        });
        await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
        const base = `http://127.0.0.1:${server.address().port}`;
        const directory = mkdtempSync(path.join(tmpdir(), 'release-artifact-'));
        const destination = path.join(directory, 'staged', 'artifact');
        try {
            await downloadReleaseArtifact(`${base}/artifact`, destination, { headers: { 'EXAMPLE-TOKEN': 'fixture-token' } });
            assert.equal(readFileSync(destination, 'utf8'), 'fixture-token');
            await assert.rejects(downloadReleaseArtifact(`${base}/redirect`, destination));
            assert.equal(readFileSync(destination, 'utf8'), 'fixture-token');
        } finally {
            server.close();
            rmSync(directory, { recursive: true, force: true });
        }
    });
});
