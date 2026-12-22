import assert from 'node:assert/strict';
import { jsonDigest, telemetryBatch, telemetryReceipt } from '@yarkivaev/scada/streams';

const point={topic:'sample.α',position:7,ordinal:0,observedAtUs:1700000000000001,valueBits:'8000000000000000'};
const batch={sourceId:'sample',incarnation:'one',first:7,last:11,previousLast:3,batchId:'sample/one/7-11',
    records:[point,{...point,ordinal:1},{...point,position:11}]};

describe('source telemetry interval',()=>{
    it('allows sparse positions, preserves repeated points and all original bits',()=>{
        assert.deepEqual(telemetryBatch(batch),batch);
        assert.deepEqual(telemetryReceipt(batch),{batchId:batch.batchId,last:11,digest:jsonDigest(batch)});
        const start={...batch,previousLast:null,first:0,last:0,batchId:'sample/one/0-0',records:[{...point,position:0}]};
        assert.deepEqual(telemetryBatch(start),start);
        assert.equal(telemetryBatch({...batch,previousLast:0}).previousLast,0);
        const copy=structuredClone(batch);
        copy.records[0].valueBits='0000000000000000';
        assert.notEqual(telemetryReceipt(copy).digest,telemetryReceipt(batch).digest);
        assert.equal(telemetryBatch({...batch,previousLast:null}).previousLast,null);
    });
    it('rejects out-of-order positions, missing ordinals and inconsistent bounds',()=>{
        for (const patch of [{previousLast:7},{first:6},{last:12},{batchId:'other'},{records:[]},
            {records:[point,point,...batch.records]},{records:batch.records.slice(1)},
            {records:[point,{...point,ordinal:3},batch.records[2]]},
            {records:[point,{...point,position:5},batch.records[2]]}]) {
            assert.throws(()=>{ telemetryBatch({...batch,...patch}); });
        }
    });
    it('rejects invalid timestamps, malformed text, nonfinite values and unsupported fields',()=>{
        for (const patch of [{topic:'\ud800'},{valueBits:'7ff0000000000000'},{valueBits:'7ff8000000000000'},
            {valueBits:'0'},{observedAtUs:1.1},{observedAtUs:2**53},{value:1},{ordinal:-0}]) {
            assert.throws(()=>{ telemetryBatch({...batch,records:[{...point,...patch},...batch.records.slice(1)]}); });
        }
    });
});
