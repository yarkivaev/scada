import assert from 'node:assert/strict';

describe('queue control safety observations', () => {
    it('treats a partial scope and unavailable assignment revisions as unknown', async () => {
        const { default: queueMonitor } = await import('../../../src/application/control/queueMonitor.js');
        const now = 100000;
        const local = { node: 'edge', vhost: '/', complete: true, at: now, queues: [], bindings: [] };
        const monitors = queueMonitor({
            node: 'edge', vhost: '/', contracts: [], rules: [], clock: () => {return now},
            samples: [{ node: 'edge', vhost: '/', async sample() { return local; } },
                { node: 'hub', vhost: '/', async sample() { throw new Error('unavailable'); } }],
            async witness() { throw new Error('no quorum'); }, async continuity() { return {}; }
        });
        assert.equal((await monitors.observe()).quorum, false);
        assert.equal((await monitors.observe()).complete, false);
        assert.deepEqual(monitors.health().scopes.map(({ node, complete }) => {return [node, complete]}), [['edge', true], ['hub', false]]);
    });

    it('gates every action on distinct continuity proofs and includes assignment revisions', async () => {
        const { default: queueMonitor } = await import('../../../src/application/control/queueMonitor.js');
        const now = 100000;
        const monitors = queueMonitor({
            node: 'edge', vhost: '/', contracts: [], rules: [{ id: 'retire' }], clock: () => {return now},
            samples: [{ node: 'edge', vhost: '/', async sample() {
                return { node: 'edge', vhost: '/', complete: true, at: now, queues: [], bindings: [] };
            } }],
            async witness() { return { '/plant/catalog': '42' }; },
            async continuity() { return { collection: true, recalculation: true, central: false }; }
        });
        const observed = await monitors.observe();
        assert.equal(observed.quorum, true);
        assert.equal(observed.continuityByRule.retire.central, false);
        assert.deepEqual(observed.witness, { '/plant/catalog': '42' });
        assert.match(observed.revision, /^[0-9a-f]{64}$/u);
    });
});

describe('queue topology audit', () => {
    it('preserves a backlog when broker inventory covers only local shovel references', async () => {
        const { default: queueMonitor } = await import('../../../src/application/control/queueMonitor.js');
        const scope = { node: 'edge', vhost: '/' };
        const snapshot = { ...scope, at: 100000, complete: true, queueReferences: [], bindings: [],
            queues: [{ name: 'legacy', consumers: 0, ready: 2, unacked: 0 }] };
        const monitor = queueMonitor({
            ...scope, contracts: [], rules: [], clock: () => { return 100000; },
            topologyAudit: [{ ...scope, queuePatterns: ['^legacy$'], referenceCoverage: 'local' }],
            samples: [{ ...scope, async sample() { return snapshot; } }],
            async witness() { return {}; }
        });
        await monitor.observe();
        const [report] = monitor.health().topologyAudit;
        assert.equal(report.referencesComplete, false);
        assert.equal(report.undeclaredQueues[0].recommendation, 'verify-route');
        assert.equal(report.undeclaredQueues[0].remainder, 'preserve');
    });

    it('compares exact bindings and proposes conserving an undeclared queue backlog only outside live references', async () => {
        const { default: queueMonitor } = await import('../../../src/application/control/queueMonitor.js');
        const now = 100000;
        const scope = { node: 'lab', vhost: '/' };
        const binding = (queue, key) => { return { source: 'events', queue, key }; };
        const row = (name, extra) => { return { name, ready: 2, unacked: 0, consumers: 0, ...extra }; };
        const snapshot = { ...scope, at: now, complete: true, queues: [row('legacy'), row('referenced'), row('active', { consumers: 1 }), row('expected')],
            bindings: [binding('legacy', '#'), binding('expected', 'wrong')], queueReferences: [{ queue: 'referenced', name: 'replica', kind: 'shovel-destination' }] };
        const monitor = queueMonitor({
            ...scope, clock: () => { return now; }, rules: [],
            contracts: [{ ...scope, queue: 'expected', type: 'consumer', bindings: [binding('expected', 'right')] },
                { ...scope, queue: 'missing', type: 'consumer', bindings: [] }],
            topologyAudit: [{ ...scope, queuePatterns: ['^(legacy|referenced|active)$'] }],
            samples: [{ ...scope, async sample() { return snapshot; } }],
            async witness() { throw new Error('unavailable'); }
        });
        await monitor.observe();
        const [audit] = monitor.health().topologyAudit;
        assert.deepEqual(audit.missingQueues, ['missing']);
        assert.deepEqual(audit.missingBindings, [binding('expected', 'right')]);
        assert.deepEqual(audit.unexpectedBindings, [{ ...binding('expected', 'wrong'), arguments: {} }]);
        assert.deepEqual(audit.undeclaredQueues.map(({ queue, recommendation, remainder }) => { return [queue, recommendation, remainder]; }), [
            ['legacy', 'review-retirement', 'preserve-and-verify'],
            ['referenced', 'verify-route', 'preserve'],
            ['active', 'verify-consumer', 'preserve']
        ]);
        assert.deepEqual(audit.undeclaredQueues[0].bindings, [{ ...binding('legacy', '#'), arguments: {} }]);
        assert.equal(audit.undeclaredQueues[0].ready, 2);
        snapshot.queueReferences = undefined;
        await monitor.observe();
        assert.equal(monitor.health().topologyAudit[0].undeclaredQueues[0].recommendation, 'verify-route');
        snapshot.complete = false;
        await monitor.observe();
        assert.equal(monitor.health().topologyAudit[0].complete, false);
        assert.deepEqual(monitor.health().topologyAudit[0].undeclaredQueues, []);
    });
});

describe('complete inventory observation', () => {
    it('reports all extra queues without proposing retirement outside the reviewed families', async () => {
        const { default: queueMonitor } = await import('../../../src/application/control/queueMonitor.js');
        const scope = { node: 'lab', vhost: '/' };
        const snapshot = { ...scope, at: 100000, complete: true, queueReferences: [], bindings: [],
            queues: ['legacy', 'new-application-queue', 'stomp-subscription-generated'].map((name) => {
                return { name, consumers: 0, ready: 0, unacked: 0 };
            }) };
        const monitor = queueMonitor({
            ...scope, contracts: [], rules: [], clock: () => { return 100000; },
            topologyAudit: [{ ...scope, inventoryAll: true, queuePatterns: ['^legacy$'] }],
            samples: [{ ...scope, async sample() { return snapshot; } }],
            async witness() { return {}; }
        });
        await monitor.observe();
        const [result] = monitor.health().topologyAudit;
        assert.equal(result.matchesDeclaredTopology, false);
        assert.deepEqual(result.undeclaredQueues.map(({ queue, recommendation }) => { return [queue, recommendation]; }), [
            ['legacy', 'review-retirement'], ['new-application-queue', 'verify-route'], ['stomp-subscription-generated', 'verify-route']
        ]);
        snapshot.queues = [];
        await monitor.observe();
        assert.equal(monitor.health().topologyAudit[0].matchesDeclaredTopology, true);
        snapshot.complete = false;
        await monitor.observe();
        assert.equal(monitor.health().topologyAudit[0].matchesDeclaredTopology, null);
    });
});
