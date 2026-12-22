import assert from 'node:assert/strict';
import * as streams from '@yarkivaev/scada/streams';

const scope = {domain:'line',sourceId:'unit',incarnation:'abc',epoch:2};
const packet = {...scope,revision:1,commandId:'command',eventId:'unit/abc/1',
    changes:[{op:'delete',machine:'m',key:'old'}]};
delete packet.epoch;

function fixture(fail) {
    const calls = [];
    const client = {
        async query(sql,args) {
            calls.push(sql.split(/\s/u)[0]);
            if (fail && sql==='COMMIT') { throw new Error('lost commit'); }
            if (sql.includes('FOR UPDATE')) {
                assert.deepEqual(args,['unit']);
                return {rows:[{...scope,revision:0}]};
            }
            return {rowCount:1};
        },
        release() { calls.push('release'); }
    };
    const pool = {async connect() { return client; }};
    const accept = streams.pgOperationAcceptance({pool,async project(db,item) {
        assert.equal(db,client);
        assert.deepEqual(item,packet);
        calls.push('project');
    }});
    return {accept,calls};
}

describe('atomic receipt boundary',()=>{
    it('returns the receipt after the projection, journal and checkpoint commit',async()=>{
        const {accept,calls} = fixture(false);
        assert.deepEqual(await accept(packet,scope),streams.operationReceipt(packet));
        assert.deepEqual(calls,['BEGIN','SELECT','INSERT','project','UPDATE','COMMIT','release']);
    });
    it('never confirms a failed commit',async()=>{
        const {accept,calls} = fixture(true);
        await assert.rejects(accept(packet,scope),/lost commit/u);
        assert.deepEqual(calls.slice(-3),['COMMIT','ROLLBACK','release']);
    });
});
