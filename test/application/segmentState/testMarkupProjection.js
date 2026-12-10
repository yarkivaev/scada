import assert from 'node:assert/strict';

describe('canonical markup projection', () => {
    let projectSegmentMarkup;
    before(async () => {
        ({ default: projectSegmentMarkup } = await import('../../../src/application/segmentState/projectSegmentMarkup.js'));
    });

    const stop = { segmentId: 'old', start: 1000, end: 7000, state: 'off', predecessorIds: [] };
    const cause = { annotationId: 'reason', segmentId: stop.segmentId, start: 2000, end: 6000, value: 'maintenance' };

    it('clips one reason to same-state descendants without changing its identity', () => {
        const left = { ...stop, segmentId: 'left', end: 3500, predecessorIds: ['old'] };
        const right = { ...stop, segmentId: 'right', start: 4500, predecessorIds: ['old'] };
        const ancestry = new Map([['old', stop]]);
        function active(segment) {
            return projectSegmentMarkup(segment, ancestry, [cause]);
        }
        assert.deepEqual(active(left), [{ start: 2000, end: 3500, annotationIds: ['reason'], value: 'maintenance' }]);
        assert.deepEqual(active(right), [{ start: 4500, end: 6000, annotationIds: ['reason'], value: 'maintenance' }]);
        assert.deepEqual(active({ ...left, state: 'on' }), []);
    });

    it('keeps both identities when two accepted causes disagree on part of a merged phase', () => {
        const second = { ...stop, segmentId: 'other' };
        const merged = { ...stop, segmentId: 'merged', predecessorIds: ['old', 'other'] };
        const ancestry = new Map([['old', stop], ['other', second]]);
        const other = { ...cause, annotationId: 'wait', segmentId: 'other', start: 5000, end: 7000, value: 'waiting' };
        assert.deepEqual(projectSegmentMarkup(merged, ancestry, [cause, other]), [
            { start: 2000, end: 5000, annotationIds: ['reason'], value: 'maintenance' },
            { start: 5000, end: 6000, annotationIds: ['reason', 'wait'], conflict: true },
            { start: 6000, end: 7000, annotationIds: ['wait'], value: 'waiting' }
        ]);
    });
});
