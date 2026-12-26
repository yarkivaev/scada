import assert from 'node:assert/strict';
import { authorized, fleetBundle, reconcile, ready, healthy } from '@yarkivaev/scada/fleet';

const node = 'station';
const key = 'scada-edge/Deployment/edge-controller';
const desired = { revision: 'new', nodes: { station: [{ key }] }, catalog: { version: 'current' } };
const view = { desired, mod: '42', reports: {}, collectors: {}, assignments: {} };

describe('Fleet Control protocol', () => {
    it('keeps the deployed controller self-contained on older runtime images', () => {
        const { data } = fleetBundle({ cluster: '123', voters: 3, prefix: 'example.org' });
        assert.match(data['state.js'], /from '.\/index.js'/u);
        for (const source of Object.values(data)) {
            assert(!source.includes('@yarkivaev/fleet'));
            for (const [, file] of source.matchAll(/from '\.\/(?<file>[^']+)'/gu)) { assert(data[file], file); }
        }
    });
    it('reports missing grants before declaring a matching target ready', async () => {
        const reports = [];
        const db = { read() { return view; }, report(snapshot, id, row) { reports.push(row); return true; } };
        const local = authorized({ inspect() { return null; } }, (path, method, body) => {
            return { status: { allowed: body.spec.resourceAttributes.verb !== 'patch' } };
        });
        await reconcile(node, db, local);
        assert.equal(reports[0].phase, 'InsufficientPermissions');
        assert.equal(reports[0].targetMod, '42');
        assert.equal(reports[0].detail, 'patch/scada-edge/deployments/edge-controller');
    });
    it('renews the held turn but releases it when collector evidence is stale', async () => {
        const events = [];
        const db = {
            read() { return { ...view, owner: node }; },
            claim() { events.push('lease'); return true; },
            report(snapshot, id, row, release) { events.push([row.phase, release]); return true; }
        };
        await reconcile(node, db, { inspect() { return { key, wait: true }; } });
        await reconcile(node, db, { inspect() { return { key, wave: 'application' }; }, apply: assert.fail });
        assert.deepEqual(events, ['lease', ['Updating', false], ['Pending', true]]);
    });
    it('requires distinct voters and an explicit scale-to-zero declaration', () => {
        const row = { leader: '1', header: { cluster_id: '123', member_id: '2' } };
        assert(!healthy([row, row], '123', 2));
        const deployment = { kind: 'Deployment', metadata: { generation: 1 }, spec: { replicas: 0 }, status: { observedGeneration: 1 } };
        assert(!ready(deployment));
        assert(ready(deployment, true));
    });
});

describe('Fleet operator interface', () => {
    it('keeps permission plans offline and refuses unapproved agent IDs and stale flags', async () => {
        const { fleetCommand } = await import('@yarkivaev/scada/fleet');
        const profile = { compile() { return desired; }, acceptsNode(id) { return id === node; } };
        const plan = fleetCommand(['preview', 'example', '--policy', node], profile, {});
        assert.deepEqual(plan.allow, [{ kind: 'Deployment', apiVersion: 'apps/v1',
            metadata: { namespace: 'scada-edge', name: 'edge-controller' }, create: false }]);
        assert.deepEqual(fleetCommand(['preview', 'example'], profile, {}), {
            revision: 'new', nodes: [node], catalogVersion: 'current' });
        for (const args of [['agent', 'other'], ['apply', 'file', 'old'], ['preview', 'file', '--policy'], ['status', 'watch']]) {
            assert.throws(() => { fleetCommand(args, profile, {}); }, /Usage/u);
        }
    });

    it('binds only streams owned by an observed reader and distinguishes omitted tasks', async () => {
        const { fleetStreamPlan } = await import('@yarkivaev/scada/fleet');
        const input = { id: 'press', streams: [{ id: 'press.heat' }] };
        const sources = [{ stream: 'press.heat', group: input.id, eligible: [node], maintenance: [] }];
        function compile(observe) {
            observe(input, 'reader-1');
            return { revision: 'a', catalog: { tasks: [] } };
        }
        assert.equal(fleetStreamPlan(compile, sources).streams[0].taskId, null);
        assert.throws(() => { fleetStreamPlan(compile, [{ ...sources[0], stream: 'foreign' }]); }, /Unresolved/u);
        assert.throws(() => { fleetStreamPlan(observe => {
            compile(observe);
            return compile(observe);
        }, sources); }, /Ambiguous/u);
    });

    it('counts fresh distinct assignments in the matching epoch, never inferring storage receipts', async () => {
        const { streamCoverage } = await import('@yarkivaev/scada/fleet');
        const task = { taskId: 'press', generation: 3 };
        const source = { stream: 'press.heat', taskId: task.taskId, copies: 1, eligible: [node], maintenance: [] };
        const plan = { revision: 'new', streams: [source] };
        const assignment = { generation: 4, catalogVersion: 'current', assignments: [task] };
        const collector = { receivedAt: 20000, receivedGeneration: 4, appliedGeneration: 4,
            tasks: [{ ...task, state: 'running', lastDelivery: 19999, reason: 'unpublished' }] };
        const observed = { ...view, assignments: { station: assignment }, collectors: { station: collector } };
        function sample(now) { return streamCoverage(plan, observed, undefined, now).streams[0]; }
        assert.equal(sample(20000).running, 1);
        assert.equal(sample(20000).centralReceipt, null);
        assert(!JSON.stringify(sample(20000)).includes('unpublished'));
        assert.equal(sample(35000).code, 'unknown');
        collector.controlEpoch = 'retired';
        assert.equal(sample(20000).code, 'unknown');
    });

    it('samples each machine once and separates unavailable, missing and future readings', async () => {
        const { siteReadings } = await import('@yarkivaev/scada/fleet');
        const input = { streams: [{ stream: 'left' }, { stream: 'right' }] };
        const scope = stream => { return { machine: 'press', keys: [stream] }; };
        const requests = [];
        async function request(url, options) {
            requests.push([url.href, options.redirect]);
            const items = ['left', 'right'].map((name, index) => {
                return { key: name, found: true, timestamp: new Date(1000 + index).toISOString() };
            });
            return { ok: true, json() { return { items }; } };
        }
        const result = await siteReadings(input, 'https://example.test', scope, request, () => { return 1000; });
        assert.deepEqual(requests, [['https://example.test/api/v1/machines/press/state', 'error']]);
        assert.equal(result.streams[0].site.oldest, 1000);
        assert.deepEqual(result.streams[1].site.missing, ['right']);
        await assert.rejects(siteReadings(input, 'https://user@example.test', scope, request));
    });
});
