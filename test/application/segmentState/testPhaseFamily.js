import assert from 'node:assert/strict';
import { assertEdit, phaseFamily } from '../../../src/application/segmentState/phaseFamily.js';

const row = { name: 'off', start_time: new Date(10000), end_time: new Date(20000), duration: 10,
    segment_id: '5a81bfd0-adf1-49c6-866b-76364b268ef9', tags: '["old"]' };
const iso = time => { return new Date(time).toISOString(); };
const body = { segmentId: row.segment_id, tags: ['new'] };
const family = phaseFamily([row],10000);
const patch = { ...body, expectedRevision:family.revision,targetRevision:family.targetRevision };

describe('phase family edit preconditions', () => {
    it('separates an edit from pending heartbeat progress and rejects changed tags', () => {
        const live = {...row,duration:0};
        const before = phaseFamily([live],10000);
        const after = phaseFamily([{...live,end_time:new Date(25000)}],10000);
        assert.equal(before.revision,after.revision);
        assert.notEqual(before.revision,family.revision);
        assertEdit(family,patch,30000);
        const updated = phaseFamily([{...row,tags:'["other"]'}],10000);
        assert.throws(() => {assertEdit(updated,patch,30000);}, /Reload/u);
    });
    it('does not merge across another state, a gap or an overlap', () => {
        const next = {...row, properties:'{"split_of":"10000"}', start_time:new Date(20000),end_time:new Date(30000)};
        assert.ok(phaseFamily([row,next],10000));
        for (const change of [{name:'on'}, {start_time:new Date(19999)}, {start_time:new Date(20001)}]) {
            assert.equal(phaseFamily([row,{...next,...change}],10000), null);
        }
    });
    it('validates the entire replacement and never silently closes an open phase', () => {
        const piece = {start:iso(10000),end:iso(20000),tag:'ok'};
        assertEdit(family,{...patch,splits:[piece]},30000);
        for (const part of [{end:iso(19000)},{start:iso(10100)},{open:true}]) {
            assert.throws(() => {assertEdit(family,{...patch,splits:[{...piece,...part}]},30000);}, /Invalid/u);
        }
    });
});
