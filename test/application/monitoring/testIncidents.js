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
        assert.equal(tablet.labels.object, '{{ $labels.device }}');
        assert.ok(tablet.annotations.summary.includes('https://grafana.example/ops/d/mill-overview'));
        for (const token of ['remote', 'local', 'tablet_last_seen_seconds']) {
            assert.ok(tablet.data[0].model.expr.includes(token));
        }
    });
});
