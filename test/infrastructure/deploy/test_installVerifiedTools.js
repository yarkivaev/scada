import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import installVerifiedTools from '../../../src/infrastructure/deploy/installVerifiedTools.js';

describe('checksum-pinned deployment tools', function() {
    it('rejects unknown content and installs the verified executable', async function() {
        const directory = mkdtempSync(join(tmpdir(), 'deployment-tool-test-'));
        const binary = Buffer.from('#!/bin/sh\nprintf fixture');
        const options = { directory, request: () => { return { url: 'https://fixture.invalid/tool' }; },
            fetch: async () => { return new Response(binary); } };
        try {
            await assert.rejects(installVerifiedTools({ fixture: { sha256: '0'.repeat(64) } }, options), /checksum mismatch/u);
            assert.throws(() => { return statSync(join(directory, 'fixture')); }, { code: 'ENOENT' });
            const sha256 = createHash('sha256').update(binary).digest('hex');
            await installVerifiedTools({ fixture: { sha256 } }, options);
            assert.deepEqual(readFileSync(join(directory, 'fixture')), binary);
            assert.equal(statSync(join(directory, 'fixture')).mode.toString(8).slice(-3), '755');
        } finally { rmSync(directory, { recursive: true, force: true }); }
    });
});
