import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readDeploymentDocument } from '../../src/infrastructure/deploy/index.js';

describe('deployment document phase selection', () => {
    let folder;
    let filename;
    beforeEach(() => {
        folder = mkdtempSync(join(tmpdir(), 'deployment-phase-'));
        filename = join(folder, 'fixture.yaml');
        writeFileSync(join(folder, 'controls.yaml'), 'controller:\n  enabled: false\n  phases:\n    active:\n      enabled: true\n');
        writeFileSync(filename, [
            'include: controls.yaml',
            'deploymentPhase:', '  section: controller', '  selection: selectedPhase', '  fields:', '    - enabled'
        ].join('\n'));
    });
    afterEach(() => { rmSync(folder, { recursive: true, force: true }); });
    it('keeps the default when the caller selects no phase', () => {
        const { controller, deploymentPhase } = readDeploymentDocument(filename);
        assert.equal(controller.enabled, false);
        assert.equal(deploymentPhase, undefined);
    });
    it('selects the phase with a path or URL fragment without creating a second file', () => {
        const url = pathToFileURL(filename);
        url.hash = 'active';
        assert.deepEqual(readDeploymentDocument(url), readDeploymentDocument(`${filename}#active`));
        assert.equal(readDeploymentDocument(url).controller.enabled, true);
    });
    it('rejects phases absent from the declared policy', () => {
        assert.throws(() => { readDeploymentDocument(`${filename}#missing`); }, /Invalid controller phase/u);
    });
});
