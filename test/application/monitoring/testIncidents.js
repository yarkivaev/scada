import assert from 'node:assert/strict';
import { grafanaIncidents } from '@yarkivaev/scada/monitoring';

const p = { id: 'mill', nodes: ['unit.1'], datasource: 'metrics', basePath: '/ops' };
describe('Grafana incidents', function () {
    it('defaults to paused even if live is a string', function () {
        const group = grafanaIncidents(p, { live: 'true' });
        assert.equal(group.rules.length, 1);
        assert.equal(group.rules[0].isPaused, true);
        assert.equal(group.rules[0].labels.delivery, 'shadow');
        assert.ok(group.rules[0].data[0].model.expr.includes('unit[.]1'));
    });
    it('requires independent observation points and validates input', function () {
        const profile = { ...p, devices: ['panel'] };
        for (const observers of [[], ['one', 'one'], ['one', '*']]) {
            assert.throws(() => { grafanaIncidents(profile, { observers }); });
        }
        assert.throws(() => { grafanaIncidents(p, { origin: 'http://untrusted' }); });
    });
    it('counts distinct voters and correlates both pings with stale application reports', function () {
        const group = grafanaIncidents({ ...p, voters: ['a', 'b', 'c', 'd'], devices: ['panel'] },
            { observers: ['remote', 'local'], live: true, origin: 'https://grafana.example' });
        assert.ok(group.rules[0].data[0].model.expr.endsWith('< bool 3'));
        assert.ok(group.rules.every(r => { return !r.isPaused && r.labels.delivery === 'live'; }));
        const tablet = group.rules[2];
        assert.equal(tablet.keepFiringFor, '10m');
        assert.equal(tablet.labels.object, '{{ .Labels.device }}');
        assert.ok(tablet.annotations.summary.includes('https://grafana.example/ops/d/mill-overview'));
        for (const token of ['remote', 'local', 'tablet_last_seen_seconds']) {
            assert.ok(tablet.data[0].model.expr.includes(token));
        }
    });
});

describe('Journal observation scope', function () {
    it('distinguishes a closed path from an admitted stale or failed observation', async function () {
        const { monitoring } = await import('@yarkivaev/scada/monitoring');
        const scoped = { ...p, domains: ['batch', 'operator'] };
        const closed = monitoring(scoped);
        assert.ok(!JSON.stringify(closed.rules).includes('EdgeJournalObservationMissing'));
        const opened = monitoring({ ...scoped, journalInstances: ['unit.1'] });
        const checks = opened.rules.groups[0].rules.filter(r => { return r.alert === 'EdgeJournalObservationMissing'; });
        assert.equal(checks.length, 2);
        assert.equal(checks[0].labels.object, 'unit.1/batch');
        assert.ok(checks[0].expr.includes('scada_edge_journal_observation_timestamp_seconds'));
        assert.ok(checks[0].expr.includes('scada_edge_journal_ready'));
        assert.ok(JSON.stringify(opened.dashboards).includes('scada_edge_journal_errors_total'));
        assert.throws(() => { monitoring({ ...scoped, journalInstances: ['unknown'] }); });
    });
});
