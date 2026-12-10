import assert from 'node:assert/strict';

function archiveConnection({position = 0,journal = null} = {}) {
    const queries = [];
    const query = async (sql, parameters) => {
        queries.push({sql,parameters});
        if (sql.startsWith('SELECT position')) { return {rows:[{position:String(position)}]}; }
        if (sql.startsWith('SELECT fingerprint')) { return {rows:journal ? [{fingerprint:journal}] : []}; }
        return {rows:[],rowCount:1};
    };
    const pool = {query,async connect() { return {query,release() {}}; }};
    return {pool,queries};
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
});
