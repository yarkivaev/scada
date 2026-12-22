import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const cli = fileURLToPath(new URL('../../../src/bin/scada.js', import.meta.url));

describe('scada run', function() {
    let dir;
    let dsl;
    beforeEach(function() {
        dir = mkdtempSync(join(tmpdir(), 'scada-runtime-'));
        dsl = join(dir, 'runtime.yaml');
        writeFileSync(join(dir, 'extension.mjs'), `
            export default {
                bindings: { room: 'Fixture room' },
                services: { demo({ config, args, write }) { write(JSON.stringify([config.room, args])); } },
                jobs: { demo({ write }) { write('job'); } }
            };
        `);
        writeFileSync(dsl, `
modules:
  - id: sample
    entry: ./extension.mjs
services:
  demo:
    driver: sample/demo
    config:
      room:
        $export: sample/room
jobs:
  demo:
    driver: sample/demo
artifacts:
  targets:
    - fixture
`);
    });
    afterEach(function() { rmSync(dir, { recursive: true, force: true }); });

    function run(...args) {
        return spawnSync(process.execPath, [cli, 'run', '--dsl', dsl, ...args], { encoding: 'utf8' });
    }

    it('loads the selected service and passes arguments after the delimiter', function() {
        const result = run('--service', 'demo', '--', '--read-only', 'pond');
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), ['Fixture room', ['--read-only', 'pond']]);
    });

    it('uses a named configuration with explicit workload overrides', function() {
        writeFileSync(dsl, `
modules:
  - id: sample
    entry: ./extension.mjs
configProfiles:
  shared:
    room:
      $export: sample/room
services:
  demo:
    driver: sample/demo
    profile: shared
    config:
      room: Local room
`);
        const result = run('--service', 'demo');
        assert.equal(result.status, 0, result.stderr);
        assert.deepEqual(JSON.parse(result.stdout), ['Local room', []]);
    });

    it('requires an explicit, single workload selection', function() {
        const result = run('--service', 'demo', '--job', 'demo');
        assert.equal(result.status, 1);
        assert.match(result.stderr, /choose exactly one/u);
        assert.equal(result.stdout, '');
    });

    it('loads a job separately from an identically named service', function() {
        const result = run('--job', 'demo');
        assert.equal(result.status, 0, result.stderr);
        assert.equal(result.stdout, 'job');
    });

    it('rejects an unknown workload without importing any extension', function() {
        writeFileSync(join(dir, 'extension.mjs'), "throw new Error('unexpected import');\n");
        const result = run('--service', 'unexpected');
        assert.equal(result.status, 1);
        assert.match(result.stderr, /unknown service unexpected/u);
        assert.doesNotMatch(result.stderr, /unexpected import/u);
    });
    it('validates one-shot collector jobs before opening any source', function() {
        writeFileSync(join(dir, 'tasks.yaml'), 'collectorTasks:\n  - taskId: reader\n    spec:\n      adapter: arbitrary\n');
        writeFileSync(dsl, `
jobs:
  finite:
    driver: core/collector
    config:
      document: tasks.yaml
      task: reader
`);
        const result = run('--job', 'finite', '--', '--render');
        assert.equal(result.status, 1);
        assert.match(result.stderr, /explicit one-shot task/u);
    });

    it('rejects replacing a module in the Core namespace', function() {
        writeFileSync(dsl, '\nmodules:\n  - id: core\n    entry: ./extension.mjs\nservices:\n  demo:\n    driver: core/demo\n');
        const result = run('--service', 'demo');
        assert.equal(result.status, 1);
        assert.match(result.stderr, /reserved or duplicate module core/u);
    });
});
