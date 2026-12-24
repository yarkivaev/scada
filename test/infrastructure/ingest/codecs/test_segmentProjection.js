import assert from 'node:assert/strict';
import segmentProjection from '../../../../src/application/siteRuntime/segmentProjection.js';

describe('Segment projection inside an existing stream transaction', function () {
    const apply = segmentProjection('postgresql://unused/test');
    const body = { type: 'retag', machine: 'line-1', name: 'idle', start: 1000, end: 2000, duration: 1, tags: ['repair'] };
    it('executes a retag on the supplied session without owning its commit', async function () {
        const calls = [];
        const client = { query(sql, args) { calls.push({ sql, args }); return { rows: [{kind:'phase',name:'idle',start_time:new Date(1000),end_time:new Date(2000),duration:1}], rowCount: 1 }; } };
        await apply(client, 'line-1', body);
        assert.equal(calls.length, 3);
        assert.match(calls[2].sql, /UPDATE segments/u);
        assert.equal(calls[2].args[4], 'line-1');
    });
    it('rejects another machine or missing session before mutating state', async function () {
        const client = { query() { assert.fail('unexpected write'); } };
        await assert.rejects(apply(client, 'line-2', body), /machine mismatch/u);
        await assert.rejects(apply(null, 'line-1', body), /transaction/u);
    });
});
