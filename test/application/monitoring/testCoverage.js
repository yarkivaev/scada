import assert from 'node:assert/strict';
import { monitoring } from '@yarkivaev/scada/monitoring';

const base = { id: 'plant', datasource: 'prom', nodes: ['one'] };
const item = { name: 'Broker', labels: { job: 'broker', instance: 'one:9000' } };
function build(items) {
    return monitoring({ ...base, coverage: [{ title: 'Metrics', view: 'paths', items }] });
}

describe('Signal coverage', function () {
    it('keeps live incidents scoped and planned signals separate from failures', function () {
        const { dashboards, rules } = build([item, { ...item, name: 'Next', planned: true }]);
        assert.deepEqual(rules, monitoring(base).rules);
        const [home, paths] = dashboards;
        assert.equal(home.panels[0].options.alertInstanceLabelFilter,
            '{installation="plant",scope="edge",priority="P1",delivery="live"}');
        const [active, planned] = paths.panels[0].targets;
        assert.match(active.expr, /timestamp\(up\{job="broker",instance="one:9000"\}/u);
        assert.ok(active.expr.includes('<= 90') && active.expr.endsWith('or vector(0)'));
        assert.ok(planned.expr.endsWith('+ 4 or vector(3)'));
        assert.equal(paths.panels[1].gridPos.y, 5);
    });
    it('rejects unscoped, duplicate or unsafe targets', function () {
        assert.throws(() => { build([item, item]); });
        for (const labels of [{}, { job: '"}' }, { '__name__': 'up' }]) {
            assert.throws(() => { build([{ ...item, labels }]); });
        }
        assert.throws(() => { build([{ ...item, metric: 'sum(up)' }]); });
    });
});
