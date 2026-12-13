import assert from 'node:assert/strict';

let relaySegmentJournal;

describe('canonical segment journal relay', () => {
    before(async () => {
        ({ default: relaySegmentJournal } = await import('../../../src/application/segmentState/relaySegmentJournal.js'));
    });
    it('publishes in order and retries an uncertain broker confirmation at the same position', async () => {
        const targetId = 'kiln/phase';
        const events = [1, 2].map(position => { return { targetId, position }; });
        let cursor = 0;
        let fail = true;
        const delivered = [];
        const relay = relaySegmentJournal({
            async readTarget() { return { revision: 2 }; },
            async readChange(_id, position) { return events[position - 1]; },
            async publishedPosition() { return cursor; },
            async advancePublished(_id, position) {
                if (cursor !== position - 1) { return false; }
                cursor = position;
                return true;
            },
            async publish(event) {
                delivered.push(event.position);
                if (fail) { throw new Error('broker timeout'); }
            }
        });
        await assert.rejects(relay(targetId), /broker timeout/u);
        assert.equal(cursor, 0);
        fail = false;
        assert.equal(await relay(targetId), 2);
        assert.deepEqual(delivered, [1, 1, 2]);
        assert.equal(await relay(targetId), 2);
    });

    it('preserves its cursor when the next event cannot be found', async () => {
        const relay = relaySegmentJournal({
            async readTarget() { return { revision: 2 }; },
            async publishedPosition() { return 1; },
            async readChange() { return null; },
            async publish() { assert.fail('unexpected publication'); },
            async advancePublished() { assert.fail('unexpected advance'); }
        });
        await assert.rejects(relay('kiln/phase'), { code: 'JOURNAL_GAP' });
    });
});
