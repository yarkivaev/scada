import assert from 'node:assert/strict';
import taggedTimeline from '../../../src/domain/timeline/taggedTimeline.js';
import taggedCycleWindows from '../../../src/domain/timeline/taggedCycleWindows.js';

describe('tagged cycle windows', function() {
    it('accepts canonical array tags alongside legacy JSON tags', function() {
        const timeline = taggedTimeline([
            { start: 100, end: 200, tags: ['begin'] },
            { start: 300, end: 400, tags: '["finish"]' }
        ]);
        assert.deepEqual(taggedCycleWindows(timeline, { from: 0, to: 400, now: 400 },
            { start: 'begin', stops: ['finish'] }), [{ start: 100, end: 300, open: false }]);
    });

    it('uses configured anchors, includes a prior cycle, and clips an open cycle at now', function() {
        const row = (start, tag) => {
            return { start, end: start + 100, tags: JSON.stringify([tag]) };
        };
        const timeline = taggedTimeline([row(100, 'begin'), row(300, 'finish'), row(500, 'begin'), row(750, 'finish')]);
        assert.deepEqual(taggedCycleWindows(timeline, { from: 200, to: 900, now: 700 },
            { start: 'begin', stops: ['abort', 'finish'] }), [
            { start: 100, end: 300, open: false },
            { start: 500, end: 700, open: true }
        ]);
    });
});
