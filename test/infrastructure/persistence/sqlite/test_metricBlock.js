import assert from 'node:assert/strict';
import { combineMetrics, metricBlock, unpackMetrics } from '../../../../src/infrastructure/persistence/sqlite/metricBlock.js';

describe('Indexed metric blocks', () => {
    const a = { observedAtUs: 1780000000000000, valueBits: '8000000000000000' };
    const b = { observedAtUs: a.observedAtUs + 1, valueBits: '3ff0000000000000' };
    it('preserves signed zero and adjacent microseconds and detects corruption', () => {
        const block = metricBlock([a, b]);
        assert.deepEqual(unpackMetrics(block), [a, b]);
        assert.throws(() => { unpackMetrics({ ...block, checksum: '' }); }, /Damaged/u);
        assert.throws(() => { metricBlock([b, a]); }, /Unordered/u);
        assert.throws(() => { metricBlock([{ ...a, valueBits: '7ff0000000000000' }]); }, /Invalid/u);
    });
    it('keeps late readings, counts divergent duplicates and preserves the original read policy', () => {
        const other = { ...a, valueBits: b.valueBits };
        const first = combineMetrics([b], [a, a, other], 'first');
        assert.deepEqual(first.rows, [a, b]);
        assert.deepEqual(first.conflicts, [{ before: a, point: other }]);
        assert.deepEqual(combineMetrics([b], [a, other], 'max').rows, [other, b]);
    });
});

import metricSeries from '../../../../src/infrastructure/persistence/sqlite/metricSeries.js';

describe('Metric windows', () => {
    const points = [900000, 1000000, 2000001, 3000000, 4000000].map((observedAtUs, i) => {
        return { observedAtUs, valueBits: [1, 2, 4].includes(i) ? '3ff0000000000000' : '0000000000000000' };
    });
    const series = metricSeries({
        before(topic, at) { return points.filter(row => { return row.observedAtUs < at; }).at(-1); },
        range(topic, a, b) { return points.filter(row => { return row.observedAtUs >= a && row.observedAtUs <= b; }); }
    });
    it('uses the preceding level and excludes a rise at the upper bound', async () => {
        const rows = await series.risesForTopic('in', 1000, 4000);
        assert.deepEqual(rows, [{ ts: new Date(1000), value: 1 }]);
        assert.deepEqual((await series.changesForTopic('in', 1000, 4000)).map(row => { return row.value; }), [0, 1, 0, 1]);
    });
    it('splits holds for a single microsecond beyond the gap and preserves chart buckets', async () => {
        const rows = await series.holdsForTopic('in', 1000, 4000, 1000);
        assert.equal(rows.length, 3);
        assert.equal((await series.rangeForTopic('in', 1000, 4000, 2000)).length, 3);
        assert.equal((await series.readings(['in'], 2))[0].timestamp, 2.000001);
    });
});
