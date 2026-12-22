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
const frameGeometry = { start: phase.start, end: phase.end, state: phase.name };
const currentPhase = { segmentId: 'phase-5', revision: 4, ...frameGeometry };

function harness({ aliasMatches = [], lineage, submit } = {}) {
    const commits = [];
    const quarantine = [];
    const requests = [];
    const prepared = new Map();
    const adapter = legacyIdentity({
        target: { targetId: 'furnace-demo:phase', machine: 'furnace-demo' },
        authority: {
            async commit(command, auth) {
                commits.push({ command, auth });
                return submit ? submit(command, auth) : { position: 8, segmentIds: ['phase-5'] };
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
        async sourceLineage(reference) {
            return typeof lineage === 'function' ? lineage(reference) : lineage;
        },
        quarantine: {
            async read(targetId, commandId) {
                return quarantine.find(item => { return item.targetId === targetId && item.commandId === commandId; });
            },
            async record(record) {
                if (!quarantine.some(item => { return item.targetId === record.targetId && item.commandId === record.commandId; })) {
                    quarantine.push(record);
                }
            }
        }
    });
    return { adapter, commits, quarantine, requests };
}

describe('Supervisor 2.0.98 phase identity', () => {
    before(async () => {
        ({ default: legacyIdentity } = await import('../../../src/application/segmentState/legacyIdentity.js'));
    });

    it('preserves a canonical ID for a boundary correction explicitly authorized by source lineage', async () => {
        const moved = { ...currentPhase, start: 1700000002000 };
        const { adapter, commits, requests } = harness({
            aliasMatches: [moved],
            lineage(reference) {
                assert.equal(reference.start, frameGeometry.start);
                assert.equal(reference.end, frameGeometry.end);
                assert.equal(reference.state, frameGeometry.state);
                return { ...moved, correction: frameGeometry };
            }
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
        const aliasMatches = [currentPhase];
        const { adapter, commits, requests } = harness({ aliasMatches });
        const first = await adapter.accept(delivery, credentials);
        aliasMatches[0] = { ...currentPhase, revision: 5, start: 1700000002000 };
        const replay = await adapter.accept({ ...delivery, expectedRevision: 8 }, credentials);
        assert.deepEqual(first, replay);
        assert.deepEqual(commits[0], commits[1]);
        assert.equal(commits[1].command.segments[0].segmentId, 'phase-5');
        assert.equal(requests.length, 1);
    });

    it('quarantines a delayed frame that would restore the archived start of a shifted phase', async () => {
        const { adapter, commits, quarantine } = harness({
            aliasMatches: [{ ...currentPhase, start: 1700000002000 }]
        });
        assert.deepEqual(await adapter.accept(delivery, credentials), {
            status: 'quarantined', reason: 'UNPROVEN_LEGACY_GEOMETRY'
        });
        assert.deepEqual(commits, []);
        assert.equal(quarantine[0].body.start, phase.start);
    });

    it('quarantines a delayed pending frame that would reopen a closed phase at the same start', async () => {
        const { adapter, commits } = harness({ aliasMatches: [currentPhase] });
        const pending = { ...phase, status: 'pending', end: phase.start, duration: 0 };
        assert.deepEqual(await adapter.accept({ ...delivery, body: pending }, credentials), {
            status: 'quarantined', reason: 'UNPROVEN_LEGACY_GEOMETRY'
        });
        assert.deepEqual(commits, []);
    });

    it('requires lineage authorization for the exact proposed geometry', async () => {
        const moved = { ...currentPhase, start: 1700000002000 };
        const { adapter, commits } = harness({
            aliasMatches: [moved],
            lineage: { ...moved, correction: { ...frameGeometry, end: 1700000005000 } }
        });
        assert.deepEqual(await adapter.accept(delivery, credentials), {
            status: 'quarantined', reason: 'UNPROVEN_LEGACY_GEOMETRY'
        });
        assert.deepEqual(commits, []);
    });

    it('quarantines conflicting current geometry for the same canonical revision', async () => {
        const { adapter, commits } = harness({
            aliasMatches: [currentPhase],
            lineage: { ...currentPhase, end: 1700000006000, correction: frameGeometry }
        });
        assert.deepEqual(await adapter.accept(delivery, credentials), {
            status: 'quarantined', reason: 'AMBIGUOUS_LEGACY_GEOMETRY'
        });
        assert.deepEqual(commits, []);
    });

    it('quarantines a legacy same-ID state replacement even if lineage knows its proposed geometry', async () => {
        const { adapter, commits } = harness({
            aliasMatches: [currentPhase],
            lineage: { ...currentPhase, correction: { ...frameGeometry, state: 'on' } }
        });
        assert.deepEqual(await adapter.accept({ ...delivery, body: { ...phase, name: 'on' } }, credentials), {
            status: 'quarantined', reason: 'LEGACY_PHASE_REPLACEMENT_REQUIRED'
        });
        assert.deepEqual(commits, []);
    });

    for (const code of ['STALE_TARGET', 'STALE_ENTITY']) {
        it(`durably quarantines a definitive ${code} failure and leaves it terminal on retry`, async () => {
            const { adapter, commits, quarantine } = harness({
                aliasMatches: [currentPhase],
                submit() { throw Object.assign(new Error('stale revision'), { code }); }
            });
            const first = await adapter.accept(delivery, credentials);
            assert.deepEqual(first, { status: 'quarantined', reason: code });
            assert.deepEqual(await adapter.accept({ ...delivery, expectedRevision: 8 }, credentials), first);
            assert.equal(commits.length, 1);
            assert.equal(quarantine.length, 1);
            assert.deepEqual(quarantine[0].body, phase);
        });
    }

    it('retries an unknown commit outcome with the original frozen command', async () => {
        let submitted = 0;
        const { adapter, commits, quarantine } = harness({
            aliasMatches: [currentPhase],
            submit() {
                submitted += 1;
                if (submitted === 1) { throw new Error('connection dropped before response'); }
                return { position: 8, segmentIds: ['phase-5'] };
            }
        });
        await assert.rejects(adapter.accept(delivery, credentials), /connection dropped/u);
        const result = await adapter.accept({ ...delivery, expectedRevision: 8 }, credentials);
        assert.equal(result.status, 'committed');
        assert.deepEqual(commits[0], commits[1]);
        assert.deepEqual(quarantine, []);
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
