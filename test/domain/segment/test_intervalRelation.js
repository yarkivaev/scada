import assert from 'node:assert/strict';
import { uniquePhase } from '../../../src/domain/segment/phaseReference.js';
import { intervalRelation, intersects } from '../../../src/domain/segment/intervalRelation.js';

describe('segment interval geometry', () => {
    const row = (start, end) => { return {start_time:new Date(start),end_time:new Date(end)}; };
    const pairs = [
        [[1,5],[1,5],'equal',true],
        [[1,8],[1,5],'contains',true],
        [[3,6],[1,7],'within',true],
        [[1,5],[3,7],'overlap-left',true],
        [[3,7],[1,5],'overlap-right',true],
        [[1,3],[3,7],'touches',false],
        [[3,7],[1,3],'touches',false],
        [[1,3],[4,7],'disjoint',false],
        [[1,1],[1,4],'within',true],
        [[4,4],[1,4],'touches',false],
        [[1,4],[1,1],'contains',true],
        [[4,4],[4,4],'equal',true]
    ];
    for (const [left,right,relation,overlap] of pairs) {
        it(`${left} relative to ${right} is ${relation}`, () => {
            assert.equal(intervalRelation(row(...left),row(...right)),relation);
            assert.equal(intersects(row(...left),row(...right)),overlap);
        });
    }
    it('refuses a stale operator reference with only partial overlap', () => {
        assert.throws(() => { uniquePhase([row(2,8)],row(1,3)); },{writeCode:'PHASE_REFERENCE_CONFLICT'});
    });
    it('rejects reversed or non-finite bounds', () => {
        assert.throws(() => { intervalRelation(row(7,1),row(1,7)); },RangeError);
        assert.throws(() => { intervalRelation(row(NaN,1),row(1,7)); },RangeError);
    });
});
