import assert from 'node:assert/strict';

let recoverArchiveGap;
const targetId = 'kiln/phase';

function retained(initial, pending = []) {
    let current = initial;
    const inbox = new Set(pending);
    return {
        async position() { return current; },
        async receive(event) {
            inbox.add(event.position);
            while (inbox.delete(current + 1)) { current += 1; }
            return { position: current };
        }
    };
}

describe('canonical archive gap recovery', () => {
    before(async () => {
        ({ default: recoverArchiveGap } = await import('../../../src/application/segmentState/recoverArchiveGap.js'));
    });

    it('reads the missing events from the retained journal and stops when the durable inbox catches up', async () => {
        const archive = retained(40, [43, 44]);
        const reads = [];
        const recover = recoverArchiveGap({ archive, async readChange(id, position) {
            reads.push([id, position]);
            return { targetId: id, position };
        }});
        assert.deepEqual(await recover(targetId, 44), { status: 'caught-up', position: 44 });
        assert.deepEqual(reads, [[targetId, 41], [targetId, 42]]);
    });

    it('bounds one replay pass and resumes from its committed cursor', async () => {
        const archive = retained(6);
        const recover = recoverArchiveGap({ archive, async readChange(id, position) { return { targetId: id, position }; } });
        assert.deepEqual(await recover(targetId, 10, { limit: 2 }), { status: 'more', position: 8 });
        assert.deepEqual(await recover(targetId, 10, { limit: 2 }), { status: 'caught-up', position: 10 });
    });

    it('requests a snapshot at the first unavailable event without advancing past it', async () => {
        const archive = retained(40, [43]);
        const recover = recoverArchiveGap({ archive, async readChange(id, position) {
            return position === 41 ? { targetId: id, position } : null;
        }});
        assert.deepEqual(await recover(targetId, 43), { status: 'snapshot-required', position: 41, missingPosition: 42 });
        assert.equal(await archive.position(), 41);
    });

    it('rejects a journal response for a different target or position before handing it to the archive', async () => {
        const archive = retained(6);
        const wrongTarget = recoverArchiveGap({ archive, async readChange(_id, position) { return { targetId: 'wrong', position }; } });
        const wrongPosition = recoverArchiveGap({ archive, async readChange(id, position) { return { targetId: id, position: position + 1 }; } });
        await assert.rejects(wrongTarget(targetId, 9), { code: 'JOURNAL_SEQUENCE_MISMATCH' });
        await assert.rejects(wrongPosition(targetId, 9), { code: 'JOURNAL_SEQUENCE_MISMATCH' });
        assert.equal(await archive.position(), 6);
    });

    it('propagates unavailable transport errors so callers can retry the same position', async () => {
        const archive = retained(10);
        const error = new Error('edge unavailable');
        const recover = recoverArchiveGap({ archive, async readChange() { throw error; } });
        await assert.rejects(recover(targetId, 11), thrown => { return thrown === error; });
        assert.equal(await archive.position(), 10);
    });

    it('recognizes a concurrent broker delivery before declaring that a snapshot is needed', async () => {
        const archive = retained(40, [42]);
        const recover = recoverArchiveGap({ archive, async readChange(id, position) {
            await archive.receive({ targetId: id, position });
            return null;
        }});
        assert.deepEqual(await recover(targetId, 42), { status: 'caught-up', position: 42 });
    });

    it('reports a blocked projection at the durable cursor without replaying past it', async () => {
        const blocked = { position: 41, code: 'PROJECTION_REFERENCE' };
        const archive = {
            async position() { return 40; },
            async receive(event) {
                assert.equal(event.position, 41);
                return { position: 40, blocked };
            }
        };
        const recover = recoverArchiveGap({ archive, async readChange(id, position) { return { targetId: id, position }; } });
        assert.deepEqual(await recover(targetId, 42), { status: 'projection-blocked', position: 40, blocked });
    });
});
