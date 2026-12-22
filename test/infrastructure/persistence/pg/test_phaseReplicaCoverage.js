import assert from 'node:assert/strict';
import { projectCoveredPhases, subtractCoveredRanges } from '../../../../src/infrastructure/persistence/pg/phaseReplicaCoverage.js';
import applyTimelineReplica from '../../../../src/infrastructure/persistence/pg/timelineReplica.js';

function phase(start,end,name,{tags = null,properties = null,duration = (end-start)/1000} = {}) {
    return {name,start_time:new Date(start).toISOString(),end_time:new Date(end).toISOString(),duration,tags,properties,
        options:null,resolved:true,consumed:true};
}

function geometry(rows) {
    return rows.map(row => { return [row.name,Date.parse(row.start_time),Date.parse(row.end_time),row.duration,row.tags]; });
}

describe('phase replica coverage', function() {
    it('keeps the physical UUID only on the original start when a correction cuts a row', function() {
        const prior = {...phase(1000,7000,'off'),segment_id:'a'};
        const next = {...phase(2000,5000,'on'),segment_id:'b'};
        const rows = projectCoveredPhases([prior],[next],[[2000,5000]],new Set());
        assert.deepEqual(rows.map(row => { return row.segment_id; }),['a','b',undefined]);
        assert.equal(prior.segment_id,'a');
    });

    it('keeps archive exteriors, operator cuts and the open suffix around a proven gap', function() {
        const prior = [phase(1000,4000,'stopped',{tags:'["first"]'}),
            phase(4000,12000,'stopped',{tags:'["second"]',properties:'{"split_of":1000}',duration:0})];
        const incoming = [phase(3000,5000,'stopped'),phase(7000,10000,'running')];
        const projected = projectCoveredPhases(prior,incoming,[[3000,10000]],new Set());
        assert.deepEqual(geometry(projected),[
            ['stopped',1000,4000,3,'["first"]'],['stopped',4000,5000,1,'["second"]'],
            ['running',7000,10000,3,null],['stopped',10000,12000,0,'["second"]']
        ]);
        assert.deepEqual(JSON.parse(projected[1].properties),{split_of:1000});
    });

    it('takes new computed properties while keeping the archive annotation when one stop moves', function() {
        const prior = [phase(3000,6000,'stopped',{properties:'{"signal":"old","operator_note":"keep"}'})];
        const incoming = [phase(2000,9000,'stopped',{properties:'{"signal":"new"}'})];
        const projected = projectCoveredPhases(prior,incoming,[[2000,9000]],new Set(['signal']));
        assert.deepEqual(geometry(projected),[['stopped',2000,9000,7,null]]);
        assert.deepEqual(JSON.parse(projected[0].properties),{signal:'new',operator_note:'keep'});
    });

    it('retains an explicit archive tag clear when replaying a previously tagged phase', function() {
        const prior = [phase(2000,9000,'stopped',{tags:'[]'})];
        const incoming = [phase(2000,9000,'stopped',{tags:'["previous-reason"]'})];
        assert.deepEqual(geometry(projectCoveredPhases(prior,incoming,[[2000,9000]],new Set())),
            [['stopped',2000,9000,7,'[]']]);
    });

    it('subtracts newer confirmed ranges without discarding the rest of an older correction', function() {
        assert.deepEqual(subtractCoveredRanges([[1000,10000],[12000,14000]],[[3000,7000],[5000,8000],[10000,13000]]),
            [[1000,3000],[8000,10000],[13000,14000]]);
    });

    it('recovers only empty exteriors of a late old-format closed phase', async function() {
        const machine = 'line-1';
        const row = {...phase(0,20000,'stopped',{tags:'["reason"]'}),machine,kind:'phase',updated_at:new Date(0).toISOString()};
        const inserts = [];
        const client = {async query(sql,params) {
            if (sql.includes('FROM timeline_replica_coverage')) {
                return {rows:[{start_time:new Date(5000),end_time:new Date(10000)}]};
            }
            if (sql.includes('FROM segments')) { return {rows:[{start_time:new Date(15000),end_time:new Date(20000)}]}; }
            if (sql.startsWith('INSERT INTO segments(')) { inserts.push(JSON.parse(params[0])); }
            return {rowCount:1};
        }};
        assert.equal(await applyTimelineReplica(client,machine,{kind:'phase',startTime:row.start_time,
            origin:'01234567-89ab-cdef-0123-456789abcdef',position:'1',row}),true);
        assert.deepEqual(geometry(inserts),[['stopped',0,5000,5,'["reason"]'],['stopped',10000,15000,5,'["reason"]']]);
    });
});
