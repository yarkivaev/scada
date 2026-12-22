import assert from 'node:assert/strict';
import { collectorMetrics, monitoring, stageObservations } from '@yarkivaev/scada/monitoring';
import runtimeHealth from '../../../src/application/runtime/runtimeHealth.js';

const inventory = [
    { machine: 'press', stage: 'read', budgetSeconds: 30 },
    { machine: 'press', stage: 'input', mode: 'pending', budgetSeconds: 15 }
];

describe('Functional evidence', () => {
    it('never uses scrape time as proof of read, receipt or rendering', () => {
        const status = stageObservations(inventory);
        assert.equal(status.render(), '');
        status.observe('press', 'read', { observedMs: 2000, successMs: 1250 });
        const text = status.render();
        assert.match(text, /scada_stage_last_success_timestamp_seconds\{[^}]+\} 1\.25/u);
        assert.equal(status.observe('press', 'read', { observedMs: 1200 }), false);
        assert.equal(status.render(), text);
        assert.throws(() => { status.observe('wrong', 'read', {}); });
        assert.throws(() => { status.observe('press', 'read', { observedMs: 1000, successMs: 1200 }); });
        assert.throws(() => { stageObservations([...inventory, ...inventory]); });
    });
    it('keeps an unknown oldest age distinct from zero pending input', () => {
        const status = stageObservations(inventory);
        status.observe('press', 'input', { observedMs: 3000, pending: 2 });
        assert.doesNotMatch(status.render(), /oldest_pending_age/u);
        status.observe('press', 'input', { observedMs: 4000, pending: 1, oldestMs: 1500 });
        assert.match(status.render(), /oldest_pending_age_seconds\{[^}]+\} 2\.5/u);
        status.observe('press', 'input', { observedMs: 6000, pending: 0, integrityFault: true });
        assert.match(status.render(), /oldest_pending_age_seconds\{[^}]+\} 0/u);
        assert.match(status.render(), /stage_integrity_fault\{[^}]+\} 1/u);
    });
    it('evaluates an unobserved stage from expected inventory and separates periodic and pending budgets', () => {
        const config = { id: 'test', nodes: ['alpha'], machines: ['press'], datasource: 'prom', stages: inventory };
        const { rules, dashboards } = monitoring(config);
        const checks = rules.groups[0].rules;
        const matrix = dashboards[0].panels.find(panel => { return panel.type === 'table'; });
        assert.match(matrix.targets[0].expr, /absent\(scada_last_observation_timestamp_seconds/u);
        assert.equal(matrix.gridPos.y + matrix.gridPos.h, dashboards[0].panels[5].gridPos.y);
        assert.equal(checks.filter(row => { return row.alert === 'EdgeStageUnknown'; }).length, 2);
        const breaches = checks.filter(row => { return row.alert === 'EdgeStageOverdue'; });
        assert.match(breaches[0].expr, /last_success_timestamp_seconds/u);
        assert.match(breaches[1].expr, /oldest_pending_age_seconds/u);
        assert.throws(() => { monitoring({ ...config, machines: [] }); });
    });
    it('exposes collector observations without reasons, payloads or invented delivery confirmations', () => {
        const task = { taskId: 'a"b', state: 'running', lastRead: 2100, lastAccept: 2200, reason: 'private' };
        const metrics = collectorMetrics({ tasks: [task], delivery: { pending: 0, droppedRecords: 2 } });
        assert.match(metrics, /last_read_timestamp_seconds/u);
        assert.match(metrics, /spool_dropped_items_total 2/u);
        assert.doesNotMatch(metrics, /private|last_delivery|last_accept/u);
        assert.ok(metrics.includes('a\\"b'));
    });
    it('leaves metrics disabled by default and permits opt-in GET only', async () => {
        const state = { status() { return { initialized: true, tasks: [] }; } };
        await Promise.all([true, false].map(async metrics => {
            const health = await runtimeHealth(state, { port: 0, metrics });
            try {
                const url = `http://127.0.0.1:${health.port}/metrics`;
                const response = await fetch(url);
                assert.equal(response.status, metrics ? 200 : 404);
                if (metrics) { assert.match(await response.text(), /scada_collector_initialized 1/u); }
                assert.equal((await fetch(url, { method: 'POST' })).status, 404);
            } finally { await health.stop(); }
        }));
    });
});
