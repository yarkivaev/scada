import assert from 'node:assert/strict';

let legacyIdentity;

const phase = {
    type: 'segment',
    status: 'completed',
    machine: 'furnace-demo',
    name: 'off',
    start: 1700000001000,
    end: 1700000004000,
    duration: 3,
    tags: ['old_reason'],
    options: null,
    properties: null
};
const delivery = {
    targetId: 'furnace-demo:phase',
    commandId: 'legacy-ingress:18',
    expectedRevision: 7,
    sourcePosition: 'ingress:18',
    checkpoint: { input: 18 },
    body: phase
};
const credentials = { writer: { id: 'edge-a', generation: 2 } };

function harness({ aliasMatches = [], lineage, receipt } = {}) {
    const commits = [];
    const quarantine = [];
    const requests = [];
    const prepared = new Map();
    const adapter = legacyIdentity({
        target: { targetId: 'furnace-demo:phase', machine: 'furnace-demo' },
        authority: {
            async commit(command, auth) {
                commits.push({ command, auth });
                return receipt ?? { position: 8, segmentIds: ['phase-5'] };
            }
        },
        async prepare(input, build) {
            const prior = prepared.get(input.commandId);
            if (prior) {
                assert.deepEqual(input, prior.input);
                return prior.outcome;
            }
            const outcome = await build();
            prepared.set(input.commandId, { input, outcome });
            return outcome;
        },
        async aliases(reference) {
            requests.push(reference);
            return aliasMatches;
        },
        async sourceLineage() { return lineage; },
        async quarantine(record) { quarantine.push(record); }
    });
    return { adapter, commits, quarantine, requests };
}

describe('Supervisor 2.0.98 phase identity', () => {
    before(async () => {
        ({ default: legacyIdentity } = await import('../../../src/application/segmentState/legacyIdentity.js'));
    });

    it('resolves a saved legacy address and preserves its canonical ID through a moved start', async () => {
        const { adapter, commits, requests } = harness({
            lineage: { segmentId: 'phase-5', revision: 4 }
        });
        const result = await adapter.accept(delivery, credentials);
        assert.deepEqual(result, { status: 'committed', receipt: { position: 8, segmentIds: ['phase-5'] } });
        assert.deepEqual(requests[0], {
            targetId: 'furnace-demo:phase',
            machine: 'furnace-demo',
            kind: 'phase',
            start: 1700000001000,
            expectedRevision: 7,
            sourcePosition: 'ingress:18'
        });
        assert.deepEqual(commits, [{ command: {
            targetId: 'furnace-demo:phase',
            commandId: 'legacy-ingress:18',
            expectedRevision: 7,
            segments: [{
                segmentId: 'phase-5',
                expectedRevision: 4,
                start: 1700000001000,
                end: 1700000004000,
                state: 'off'
            }],
            retire: [],
            checkpoint: { input: 18 }
        }, auth: credentials }]);
    });

    it('reuses an archived alias and sends the same command on redelivery', async () => {
        const aliasMatches = [{ segmentId: 'phase-5', revision: 4 }];
        const { adapter, commits, requests } = harness({ aliasMatches });
        const first = await adapter.accept(delivery, credentials);
        aliasMatches[0] = { segmentId: 'phase-5', revision: 5 };
        const replay = await adapter.accept({ ...delivery, expectedRevision: 8 }, credentials);
        assert.deepEqual(first, replay);
        assert.deepEqual(commits[0], commits[1]);
        assert.equal(commits[1].command.segments[0].segmentId, 'phase-5');
        assert.equal(requests.length, 1);
    });

    it('quarantines duplicate legacy addresses for different phases', async () => {
        const { adapter, commits, quarantine } = harness({
            aliasMatches: [{ segmentId: 'phase-5', revision: 4 }, { segmentId: 'phase-9', revision: 1 }]
        });
        assert.deepEqual(await adapter.accept(delivery, credentials), {
            status: 'quarantined', reason: 'AMBIGUOUS_LEGACY_IDENTITY'
        });
        assert.deepEqual(commits, []);
        assert.equal(quarantine[0].sourcePosition, 'ingress:18');
        assert.deepEqual(quarantine[0].body, phase);
    });

    it('quarantines a lineage record that disagrees with the saved legacy address', async () => {
        const { adapter, commits } = harness({
            aliasMatches: [{ segmentId: 'phase-9', revision: 1 }],
            lineage: { segmentId: 'phase-5', revision: 4 }
        });
        assert.deepEqual(await adapter.accept(delivery, credentials), {
            status: 'quarantined', reason: 'AMBIGUOUS_LEGACY_IDENTITY'
        });
        assert.deepEqual(commits, []);
    });

    it('quarantines an unknown start without proof of a new phase from the source', async () => {
        const { adapter, commits } = harness();
        assert.deepEqual(await adapter.accept(delivery, credentials), {
            status: 'quarantined', reason: 'UNKNOWN_LEGACY_IDENTITY'
        });
        assert.deepEqual(commits, []);
    });

    it('lets authority create an open phase only when lineage establishes a new phase', async () => {
        const { adapter, commits } = harness({ lineage: { create: true } });
        await adapter.accept({
            ...delivery,
            body: { ...phase, status: 'pending', end: phase.start, duration: 0 }
        }, credentials);
        assert.deepEqual(commits[0].command.segments, [{ start: 1700000001000, end: null, state: 'off' }]);
    });

    it('does not bind a different machine through the pilot target', async () => {
        const { adapter, commits, requests } = harness({ lineage: { create: true } });
        assert.deepEqual(await adapter.accept({
            ...delivery,
            body: { ...phase, machine: 'other-furnace' }
        }, credentials), { status: 'quarantined', reason: 'LEGACY_TARGET_MISMATCH' });
        assert.deepEqual(commits, []);
        assert.deepEqual(requests, []);
    });

    it('quarantines invalid phase bounds before looking up an ID', async () => {
        const { adapter, commits, requests } = harness({ lineage: { create: true } });
        assert.deepEqual(await adapter.accept({
            ...delivery,
            body: { ...phase, end: phase.start }
        }, credentials), { status: 'quarantined', reason: 'INVALID_LEGACY_PHASE' });
        assert.deepEqual(commits, []);
        assert.deepEqual(requests, []);
    });

    for (const type of ['retag', 'split', 'split-family']) {
        it(`quarantines a legacy ${type} frame on the processor path`, async () => {
            const { adapter, commits } = harness({ aliasMatches: [{ segmentId: 'phase-5', revision: 4 }] });
            assert.deepEqual(await adapter.accept({ ...delivery, body: { ...phase, type } }, credentials), {
                status: 'quarantined', reason: 'LEGACY_MARKUP_REQUIRES_AUTHORITY'
            });
            assert.deepEqual(commits, []);
        });
    }
});
