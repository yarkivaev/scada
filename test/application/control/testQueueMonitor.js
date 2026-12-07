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
