import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import yaml from 'js-yaml';

function render(etcd) {
    const root = mkdtempSync(join(tmpdir(), 'member-chart-'));
    try {
        mkdirSync(join(root, 'templates'));
        writeFileSync(join(root, 'Chart.yaml'), 'apiVersion: v2\nname: fixture\nversion: 0.1.0\n');
        copyFileSync(new URL('../../charts/scada-workloads/templates/_etcd-member.tpl', import.meta.url), join(root, 'templates/_member.tpl'));
        writeFileSync(join(root, 'templates/member.yaml'), '{{ include "scada.workloads.etcdMember" (dict "name" "member" "values" .Values) }}');
        const values = { member: { id: 'north', address: 'north.invalid', tlsSecret: 'tls', etcd },
            clientPort: 32379, peerPort: 32380, storage: '1Gi', storageClass: 'local',
            etcdImage: 'fixture.invalid/member:1', initialCluster: 'north=https://north.invalid:32380',
            initialClusterToken: 'fixture', initialClusterState: 'existing', autoCompactionRetention: '1h',
            memberResources: { limits: { cpu: '1', memory: '384Mi' } } };
        const text = execFileSync('helm', ['template', 'fixture', root, '-f', '-'], {
            timeout: 30000, encoding: 'utf8', input: JSON.stringify(values)
        });
        return yaml.loadAll(text).find(row => { return row.kind === 'StatefulSet'; }).spec.template.spec.containers[0];
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
}

describe('etcd member runtime', function() {
    this.timeout(65000);
    it('only adds the selected Go settings and snapshot count', () => {
        const original = render();
        assert.equal(original.env, undefined);
        assert(!original.args.some(arg => { return arg.startsWith('--snapshot-count='); }));
        const tuned = render({ goMemoryLimitMiB: 224, goMaxProcs: 2, snapshotCount: 4000 });
        assert.deepEqual(tuned, { ...original, args: [...original.args, '--snapshot-count=4000'],
            env: [{ name: 'GOMEMLIMIT', value: '224MiB' }, { name: 'GOMAXPROCS', value: '2' }] });
    });
});
