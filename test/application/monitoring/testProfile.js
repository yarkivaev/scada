import assert from 'node:assert/strict';
import { collectEtcd, monitoring } from '@yarkivaev/scada/monitoring';

const profile = { id: 'factory', nodes: ['alpha', 'beta'], voters: ['alpha', 'beta', 'gamma'],
    devices: ['station.1'], machines: ['press'], datasource: 'prometheus' };

describe('Edge monitoring release', function () {
    it('scopes every target and keeps notification policy in shadow', function () {
        const { dashboards, rules } = monitoring(profile);
        assert.equal(new Set(dashboards.map(view => { return view.uid; })).size, 3);
        assert.ok(dashboards.every(view => { return view.links.length === 2; }));
        assert.ok(rules.groups[0].rules.every(rule => { return rule.labels.delivery === 'shadow'; }));
        const majority = rules.groups[0].rules.find(rule => { return rule.alert === 'EdgeControlMajorityUnverified'; });
        assert.ok(majority.expr.endsWith('< 2'));
        assert.ok(JSON.stringify(dashboards).includes('station[.]1'));
        assert.ok(JSON.stringify(rules).includes('absent_over_time'));
    });
    it('works without a terminal fleet or a control cluster', function () {
        const other = monitoring({ id: 'mill', datasource: 'local', nodes: ['solo'] });
        assert.ok(other.rules.groups[0].rules.every(rule => { return !/Terminal|Control/u.test(rule.alert); }));
        assert.ok(!JSON.stringify(other).includes('alpha'));
    });
    it('keeps closed exports out of alert rules and uses a scoped receipt age on admitted paths', function () {
        const bundle = monitoring({ ...profile, basePath: '/metrics', routes: ['batches'], domains: ['jobs'] });
        const active = bundle.rules.groups[0].rules.find(item => { return item.alert === 'EdgeExportPending'; });
        assert.ok(active.expr.includes('scada_replication_assigned'));
        assert.ok(active.expr.includes('scada_replication_observed_timestamp_seconds'));
        assert.ok(active.expr.includes('site="factory"'));
        assert.ok(bundle.dashboards[0].links[0].url.startsWith('/metrics/d/'));
        assert.ok(!JSON.stringify(monitoring(profile)).includes('scada_replication_'));
        assert.throws(() => { monitoring({ ...profile, basePath: '//example.com' }); });
    });
    it('rejects selector injection, duplicates and invalid thresholds', function () {
        for (const input of [{ devices: ['.*'] }, { nodes: ['abc', 'abc'] }, { freshness: -1 }, { nodes: [] }]) {
            assert.throws(() => { monitoring({ ...profile, ...input }); });
        }
    });
    it('only reads status and metrics and preserves the last real success on failure', async function () {
        const peers = [{ role: 'control', node: 'alpha' }, { role: 'control', node: 'beta' }];
        const state = new Map();
        const seen = new Set();
        function read(peer, path) {
            seen.add(path);
            if (path === '/metrics') { return 'etcd_server_quota_backend_bytes 1024'; }
            return { dbSize: 20, dbSizeInUse: 10, raftIndex: peer.node === 'alpha' ? 50 : 40,
                raftAppliedIndex: 40, leader: '7' };
        }
        const healthy = await collectEtcd(peers, read, state, 5, () => { return 40000; });
        assert.deepEqual([...seen].sort(), ['/metrics', '/v3/maintenance/status']);
        assert.match(healthy, /scada_etcd_raft_lag\{[^}]+beta"\} 10/u);
        const lost = await collectEtcd(peers, () => { throw new Error('timeout'); }, state, 5, () => { return 60000; });
        assert.match(lost, /last_success_timestamp_seconds\{[^}]+\} 40/u);
        assert.match(lost, /healthy\{[^}]+\} 0/u);
    });
});
