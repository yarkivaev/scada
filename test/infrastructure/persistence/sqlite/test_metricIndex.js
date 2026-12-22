import assert from 'node:assert/strict';
import Database from 'better-sqlite3';
import metricIndex from '../../../../src/infrastructure/persistence/sqlite/metricIndex.js';

const options = { sourceId: 'source', incarnation: 'a', policy: 'first', owns(topic) { return topic === 'in'; } };
function batch(position, previousLast, bits) {
    const records = [{ topic: 'in', position, ordinal: 0, observedAtUs: 1700000000000012, valueBits: bits }];
    return { sourceId: 'source', incarnation: 'a', first: position, last: position, previousLast,
        batchId: `source/a/${position}-${position}`, records };
}
describe('Atomic metric index', () => {
    const first = batch(0, null, '8000000000000000');
    const second = batch(7, 0, '3ff0000000000000');
    let db;
    let index;
    beforeEach(() => {
        db = new Database(':memory:');
        index = metricIndex(db, options);
    });
    afterEach(() => { db.close(); });
    it('retains both input versions, blocks a missing interval and replays after reopening', () => {
        assert.throws(() => { index.apply(second); }, /gap/u);
        const a = index.apply(first);
        const b = index.apply(second);
        assert.deepEqual(index.apply(first), a);
        assert.throws(() => { index.apply(batch(7, 0, '0000000000000000')); }, /Conflicting/u);
        assert.equal(db.prepare('SELECT count(*) AS n FROM metric_conflicts').get().n, 1);
        assert.equal([...index.range('in', 0, 1700000000000012)][0].valueBits, first.records[0].valueBits);
        assert.throws(() => { index.confirm(b); }, /order/u);
        assert.deepEqual(index.next(), first);
        index.confirm(a);
        const reopened = metricIndex(db, options);
        assert.deepEqual(reopened.next(), second);
        reopened.confirm(b);
        reopened.confirm(a);
        assert.equal(reopened.next(), null);
        assert.equal(reopened.cursor(), 7);
        assert.deepEqual([...reopened.readRange(0, 7)], [first, second]);
        assert.throws(() => { Array.from(reopened.readRange(1, 7)); }, /boundary/u);
    });
    it('rolls back blocks when the receipt fails', () => {
        db.exec("CREATE TRIGGER fail BEFORE INSERT ON metric_batches BEGIN SELECT RAISE(ABORT, 'fixture'); END");
        assert.throws(() => { index.apply(first); }, /fixture/u);
        assert.equal(index.cursor(), null);
        assert.deepEqual([...index.range('in', 0, Number.MAX_SAFE_INTEGER)], []);
    });
});
