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
