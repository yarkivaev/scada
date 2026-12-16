import assert from 'node:assert/strict';

let canonicalTimelineRead;

function example(id, start, end, { parents = [], retired = false } = {}) {
    return { segmentId: id, start, end, revision: 1, state: 'off', predecessorIds: parents, retired };
}

describe('canonical timeline reads', () => {
    before(async () => {
        ({ default: canonicalTimelineRead } = await import('../../../src/application/segmentState/canonicalTimelineRead.js'));
    });

    it('projects inherited markup from the same archive snapshot as the moved segment', async () => {
        const current = example('current', 11000, 21000, { parents: ['old'] });
        const ancestor = example('old', 10000, 20000, { retired: true });
        const mark = { annotationId: 'reason', segmentId: 'old', start: 11000, end: 21000, value: 'repair' };
        const archive = { async timelineSnapshot(targetId, selection) {
            assert.equal(targetId, 'oven/phase');
            assert.deepEqual(selection, { from: 11000, to: 23000 });
            return { position: 7, segments: [current], lineage: [ancestor, current], markup: [mark] };
        } };
        const reads = canonicalTimelineRead({ archive, targetId: 'oven/phase', clock: () => { return 23000; } });
        const [row] = await reads.list({ from: new Date(11000), to: new Date(23000) });
        assert.equal(row.segmentId, 'current');
        assert.equal(row.targetRevision, 7);
        assert.deepEqual(row.tags, ['repair']);
        assert.equal(row.start_time.getTime(), 11000);
        assert.deepEqual(row.markup, [{ start: 11000, end: 21000, annotationIds: ['reason'], value: 'repair' }]);
    });

    it('exposes conflicting reasons by interval without presenting an arbitrary tag as selected', async () => {
        const segment = example('segment', 10000, 20000);
        const markup = ['repair', 'changeover'].map(value => {
            return { annotationId: value, segmentId: 'segment', start: 10000, end: 20000, value };
        });
        const archive = { async timelineSnapshot(_targetId, selection) {
            assert.deepEqual(selection, { segmentId: 'segment' });
            return { position: 3, segments: [segment], lineage: [segment], markup };
        } };
        const row = await canonicalTimelineRead({ archive, targetId: 'oven/phase' }).rowById('segment');
        assert.deepEqual(row.tags, []);
        assert.equal(row.markup[0].conflict, true);
    });
    it('exposes independent fields without changing legacy whole-segment tags or properties', async () => {
        const segment = example('segment', 1000, 2000);
        const archive = { async timelineSnapshot() {
            return { position: 3, segments: [segment], lineage: [segment], markup: [
                { annotationId: 'reason', segmentId: 'segment', start: 1000, end: 2000, value: 'repair',
                    data: { tags: ['repair'], properties: { category: 'maintenance' } } },
                { annotationId: 'note', segmentId: 'segment', start: 1050, end: 1100, field: 'note', value: 'check bearing' }
            ] };
        } };
        const row = await canonicalTimelineRead({ archive, targetId: 'oven/phase' }).rowById('segment');
        assert.deepEqual(row.tags, ['repair']);
        assert.deepEqual(row.properties, { category: 'maintenance' });
        assert.deepEqual(row.markup[1], { start: 1050, end: 1100, field: 'note', annotationIds: ['note'], value: 'check bearing' });
    });

});

describe('pending markup identity', () => {
    it('keeps the UUID on pending requests and follows only its own eventual closing boundary', async () => {
        const { default: read } = await import('../../../src/application/segmentState/canonicalTimelineRead.js');
        const segment = { ...example('current', 1000, null), data: { options: ['repair'] } };
        const markup = [];
        const archive = { async timelineSnapshot() {
            return { position: 4, segments: [segment], lineage: [segment], markup };
        } };
        const port = read({ archive, targetId: 'oven/phase' });
        const [pending] = await port.pending();
        assert.equal(pending.id, 'current');
        assert.equal(pending.targetRevision, 4);
        markup.push({ annotationId: 'tag', segmentId: 'current', start: 1000, end: 1400, value: 'repair',
            data: { followsPhaseEnd: true } });
        assert.deepEqual(await port.pending(), []);
        segment.end = 1700;
        const row = await port.rowById('current');
        assert.equal(row.markup[0].end, 1700);
        assert.deepEqual(row.tags, ['repair']);
        assert.equal(markup[0].end, 1400);
    });
});
