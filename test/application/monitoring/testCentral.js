import assert from 'node:assert/strict';
import { monitoring, grafanaIncidents } from '@yarkivaev/scada/monitoring';

const base = { id: 'plant', datasource: 'prom', nodes: ['one'] };
const volume = { claim: 'data.1', warning: 60, critical: 75 };
const central = { namespace: 'receiver', volumes: [volume, { claim: 'data2', warning: 70, critical: 90 }] };

describe('Central storage', function () {
    it('scopes storage, differentiates budgets and preserves missing observations', function () {
        const { dashboards, rules } = monitoring({ ...base, central });
        const panels = dashboards[2].panels.slice(-10);
        assert.equal(panels[0].fieldConfig.defaults.thresholds.steps[2].value, 75);
        assert.match(panels[4].targets[0].expr, /data\[\.\]1\|data2/u);
        assert.ok(panels.every(item => { return item.targets[0].expr.includes('namespace="receiver"'); }));
        const checks = rules.groups[0].rules.slice(-6);
        assert.ok(checks.every(item => { return item.labels.delivery === 'shadow'; }));
        assert.equal(checks[0].labels.object, 'data.1');
        assert.match(checks[0].expr, /^absent/u);
        assert.match(checks[1].expr, />= 60$/u);
        assert.match(checks[5].expr, />= 90$/u);
    });
    it('keeps critical delivery opt-in and retains claim labels', function () {
        const { rules } = grafanaIncidents({ ...base, central });
        const rule = rules.at(-1);
        assert.ok(rule.isPaused);
        assert.equal(rule.labels.object, '{{ .Labels.persistentvolumeclaim }}');
        assert.match(rule.data[0].model.expr, />= bool 75\) or .*>= bool 90/u);
        assert.equal(rules.length, grafanaIncidents(base).rules.length + 1);
    });
    it('rejects unscoped, ambiguous and unsafe budgets', function () {
        for (const volumes of [[], [volume, volume], [{ ...volume, critical: 60 }],
            [{ ...volume, warning: -1 }], [{ ...volume, claim: 'a"}' }]]) {
            assert.throws(() => { monitoring({ ...base, central: { ...central, volumes } }); });
        }
    });
});
