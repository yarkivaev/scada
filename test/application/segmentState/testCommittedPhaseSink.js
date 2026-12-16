import assert from 'node:assert/strict';
import committedPhaseSink from '../../../src/application/segmentState/committedPhaseSink.js';

describe('committed phase receiver boundary', function() {
    it('rejects unknown tracks, unkeyed frames and non-phase events before connecting', function() {
        const pool = {connect:assert.fail};
        const anchors = {press:'2026-01-01T00:00:00.000Z'};
        const receive = committedPhaseSink(pool,{anchors,authorize:assert.fail});
        const row = {machine:'press',name:'working',kind:'phase',type:'segment',
            start:Date.parse(anchors.press),end:Date.parse(anchors.press),duration:0};
        assert.throws(() => { receive(row); });
        assert.throws(() => { receive({...row,machine:'mill',committedOutputId:'1'}); });
        assert.throws(() => { receive({...row,kind:'shift',committedOutputId:'2'}); });
        assert.throws(() => { receive({...row,committedOutputId:'3',timelineChange:{}}); });
        assert.throws(() => { committedPhaseSink(pool,{anchors}); });
    });
});
