import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';

function archiveConnection({position = 0,snapshotPosition = 0,journal = null,buffered = [],projectionError} = {}) {
    const queries = [];
    const query = async (sql, parameters) => {
        queries.push({sql,parameters});
        if (sql.startsWith('SELECT position')) { return {rows:[{position:String(position),snapshot_position:String(snapshotPosition)}]}; }
        if (sql.startsWith('SELECT fingerprint')) { return {rows:journal ? [{fingerprint:journal}] : []}; }
        if (sql.startsWith('SELECT event,fingerprint')) { return {rows:buffered}; }
        if (sql.startsWith('INSERT INTO segment_state_archive_markup') && projectionError) { throw projectionError; }
        return {rows:[],rowCount:1};
    };
    const pool = {query,async connect() { return {query,release() {}}; }};
    return {pool,queries};
}

function blockedArchive(projectionError) {
    const first = {targetId:'line-1',position:1,commandId:'first',segments:[],markup:[]};
    const second = {...first,position:2,commandId:'second',markup:[{
        annotationId:'note-1',segmentId:'unknown-segment',revision:1,start:1000,end:2000,value:'reason'
    }]};
    const buffered = [{event:second,fingerprint:'retained-fingerprint'}];
    return {...archiveConnection({buffered,projectionError}),first};
}

describe('canonical PostgreSQL segment archive', function() {
    it('rejects a journal gap and leaves the target position readable', async function() {
        const {default:segmentStateArchive} = await import('../../../../src/infrastructure/persistence/pg/segmentStateArchive.js');
        const {pool} = archiveConnection();
        const archive = segmentStateArchive(pool);
        const event = {targetId:'line-1',position:2,commandId:'second',segments:[],markup:[]};
        await assert.rejects(archive.apply(event),{code:'ARCHIVE_POSITION_GAP'});
        assert.equal(await archive.position(event.targetId),0);
    });

    it('accepts a byte-equivalent replay at the same position and refuses divergent content', async function() {
        const {default:segmentStateArchive} = await import('../../../../src/infrastructure/persistence/pg/segmentStateArchive.js');
        const initial = archiveConnection();
        const event = {targetId:'line-1',position:1,commandId:'first',segments:[],markup:[]};
        assert.equal(await segmentStateArchive(initial.pool).apply(event),true);
        const journal = initial.queries.find(({sql}) => { return sql.startsWith('INSERT INTO segment_state_archive_journal'); });
        const {pool} = archiveConnection({position:1,journal:journal.parameters[3]});
        const restarted = segmentStateArchive(pool);
        assert.equal(await restarted.apply({markup:[],segments:[],commandId:'first',position:1,targetId:'line-1'}),false);
        await assert.rejects(restarted.apply({...event,commandId:'different'}),{code:'ARCHIVE_EVENT_CONFLICT'});
    });

    it('admits a future broker delivery without advancing the contiguous position', async function() {
        const {default:segmentStateArchive} = await import('../../../../src/infrastructure/persistence/pg/segmentStateArchive.js');
        const {pool,queries} = archiveConnection();
        const event = {targetId:'line-1',position:2,commandId:'second',segments:[],markup:[]};
        assert.deepEqual(await segmentStateArchive(pool).receive(event),{position:0,duplicate:false});
        const stored = queries.find(({sql}) => { return sql.startsWith('INSERT INTO segment_state_archive_inbox'); });
        assert.deepEqual(JSON.parse(stored.parameters[4]),event);
        assert.equal(queries.at(-1).sql,'COMMIT');
    });

    it('preserves independent markup fields when applying a committed event', async function() {
        const {default:segmentStateArchive} = await import('../../../../src/infrastructure/persistence/pg/segmentStateArchive.js');
        const {pool,queries} = archiveConnection();
        const row = {annotationId:'note-1',segmentId:'phase',revision:1,start:1000,end:1500,field:'note',value:'check bearing'};
        const event = {targetId:'line-1',position:1,commandId:'scoped-edit',segments:[],markup:[row]};
        assert.equal(await segmentStateArchive(pool).apply(event),true);
        const projection = queries.find(({sql}) => { return sql.startsWith('INSERT INTO segment_state_archive_markup'); });
        assert.deepEqual(JSON.parse(projection.parameters[1]),[row]);
    });

    it('reads the archive cursor and segment rows in the same database statement', async function() {
        const {default:segmentStateArchive} = await import('../../../../src/infrastructure/persistence/pg/segmentStateArchive.js');
        const segment = {segmentId:'stable-id',start:2000,end:null};
        const reads = [];
        const archive = segmentStateArchive({async query(sql,parameters) {
            reads.push({sql,parameters});
            return {rows:[{position:'13',segments:[segment]}]};
        }});
        assert.deepEqual(await archive.context('line-1',{from:3000,to:4000}),{position:13,segments:[segment]});
        assert.equal(reads.length,1);
        assert.deepEqual(reads[0].parameters,['line-1',3000,4000]);
    });

    it('commits the gap filler and durably records a safe diagnostic for the blocked buffered head', async function() {
        const {default:segmentStateArchive} = await import('../../../../src/infrastructure/persistence/pg/segmentStateArchive.js');
        const error = Object.assign(new Error('raw database error details'),{code:'23503',table:'segment_state_archive_markup'});
        const {pool,queries,first} = blockedArchive(error);
        const expected = {position:1,duplicate:false,blocked:{position:2,code:'ARCHIVE_MARKUP_SEGMENT_MISSING'}};
        assert.deepEqual(await segmentStateArchive(pool).receive(first),expected);
        const diagnostic = queries.find(({sql}) => { return sql.startsWith('UPDATE segment_state_archive_inbox'); });
        const rollback = queries.findIndex(({sql}) => { return sql.startsWith('ROLLBACK TO SAVEPOINT'); });
        assert.ok(rollback >= 0 && rollback < queries.indexOf(diagnostic));
        assert.deepEqual(diagnostic.parameters,['line-1',2,'ARCHIVE_MARKUP_SEGMENT_MISSING']);
        assert.equal(queries.at(-1).sql,'COMMIT');
    });

    it('rolls back the entire catch-up on a transient database error', async function() {
        const {default:segmentStateArchive} = await import('../../../../src/infrastructure/persistence/pg/segmentStateArchive.js');
        const error = Object.assign(new Error('statement was canceled'),{code:'57014',table:'segment_state_archive_markup'});
        const {pool,queries,first} = blockedArchive(error);
        await assert.rejects(segmentStateArchive(pool).receive(first),thrown => { return thrown === error; });
        assert.equal(queries.some(({sql}) => { return sql.startsWith('UPDATE segment_state_archive_inbox'); }),false);
        assert.equal(queries.at(-1).sql,'ROLLBACK');
    });

    it('only acknowledges unknown prior journal positions covered by a trusted installed snapshot',async function() {
        const {default:segmentStateArchive} = await import('../../../../src/infrastructure/persistence/pg/segmentStateArchive.js');
        const archive = segmentStateArchive(archiveConnection({position:7,snapshotPosition:6}).pool);
        const event = {targetId:'line-1',position:6,commandId:'old',segments:[],markup:[]};
        assert.deepEqual(await archive.receive(event),{position:7,duplicate:true});
        await assert.rejects(archive.receive({...event,position:7}),{code:'ARCHIVE_EVENT_CONFLICT'});
    });

    it('checks the expected source key before opening an archive write transaction',async function() {
        const {default:segmentStateArchive} = await import('../../../../src/infrastructure/persistence/pg/segmentStateArchive.js');
        const {exportSegmentSnapshot} = await import('../../../../src/application/segmentState/segmentSnapshot.js');
        const {privateKey} = generateKeyPairSync('ed25519');
        const {publicKey} = generateKeyPairSync('ed25519');
        const capture = exportSegmentSnapshot({sourceId:'site-1',privateKey,store:{readSnapshot() {
            return {position:6,segments:[],markup:[]};
        }}});
        const snapshot = await capture('line-1');
        const archive = segmentStateArchive({connect() { assert.fail('an untrusted snapshot never opens an archive transaction'); }});
        await assert.rejects(archive.installSnapshot(snapshot,{sourceId:'site-1',targetId:'line-1',publicKey,minimumPosition:5}),
            {code:'SNAPSHOT_UNTRUSTED'});
    });
});
