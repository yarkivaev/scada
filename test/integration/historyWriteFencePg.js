import committedPhaseSink from '../../src/application/segmentState/committedPhaseSink.js';
import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { GenericContainer, Wait } from 'testcontainers';
import pg from 'pg';
import { decodeSegmentBody } from '../../src/infrastructure/ingest/codecs/segmentCodec.js';
import { createEdgeApi } from '../../src/infrastructure/http/edge/edgeApi.js';
import { deliverHistoryReplica } from '../../src/infrastructure/persistence/pg/historyReplicaOutbox.js';
import historyPg from '../../src/infrastructure/persistence/pg/history.js';
import historyAbsorb from '../../src/infrastructure/persistence/pg/historyAbsorb.js';
import { segmentRecipient } from '../../src/infrastructure/ingest/pipelines/segmentPipeline.js';

describe('fenced segment recipient on Postgres', function() {
    this.timeout(120000);
    let container;
    let pool;
    let url;
    before(async function() {
        const configured = process.env.SCADA_WRITE_FENCE_TEST_DATABASE_URL;
        if (!configured) {
            container = await new GenericContainer('postgres:16-alpine')
                .withEnvironment({POSTGRES_PASSWORD:'test'}).withExposedPorts(5432)
                .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
                .start();
        }
        url = configured ?? `postgresql://postgres:test@${container.getHost()}:${container.getMappedPort(5432)}/postgres`;
        pool = new pg.Pool({ connectionString: url });
        if (container) {
            const migrations = [
                'V0001__baseline.sql','V0002__sink_extension_tables.sql','V0005__user_decisions_operator.sql',
                'V0008__segments_updated_at.sql','V0013__contiguous_phase_inbox.sql',
                'V0015__segment_write_receipts.sql','V0016__timeline_replica_positions.sql','V0019__timeline_replica_coverage.sql',
                'V0020__segment_state_archive.sql','V0021__segment_state_archive_inbox.sql',
                'V0022__segment_state_archive_projection_error.sql',
                'V0023__segment_state_archive_snapshot.sql',
                'E0001__edge_metrics.sql','E0006__historical_telemetry.sql',
                'E0009__history_continuation.sql','E0019__segment_write_fence.sql',
                'E0021__history_replica_outbox.sql','E0023__timeline_replica_changes.sql','E0028__processor_output_generation.sql',
                'E0029__classifier_late_input.sql','E0033__canonical_late_observation_dispatch.sql'
            ];
            for (const file of migrations) {
                // eslint-disable-next-line no-await-in-loop
                await pool.query(await readFile(new URL(`../../db/migrations/${file}`,import.meta.url),'utf8'));
            }
        }
    });
    after(async function() { await pool?.end(); await container?.stop(); });

    it('continues a legacy tail atomically, rejects a gap and returns the committed receipt after reply loss', async function() {
        const machine = randomUUID();
        const anchors = {[machine]:new Date(1000).toISOString()};
        const legacy = segmentRecipient(url,pool,{phaseAnchors:new Map(Object.entries(anchors))}).dispatch;
        const first = {name:'working',start:1000,end:1000,duration:0};
        await legacy.accept(decodeSegmentBody({machine,type:'segment',kind:'phase',...first}));
        let enabled = false;
        const receive = committedPhaseSink(pool,{anchors,authorize() { return enabled; }});
        const transition = {machine,type:'phase-transition',committedOutputId:'phase:1',
            pieces:[{...first,end:3000,duration:2},{name:'idle',start:3000,end:3000,duration:0}]};
        await assert.rejects(receive(transition),/Unconfirmed/u);
        enabled = true;
        const update = {machine,type:'segment',kind:'phase',name:'idle',start:3000,end:5000,duration:0,committedOutputId:'phase:2'};
        await assert.rejects(receive(update),/Unconfirmed/u);
        const receipts = async () => { return (await pool.query('SELECT output_id FROM segment_write_receipts WHERE machine=$1',[machine])).rowCount; };
        assert.equal(await receipts(),0);
        const results = await Promise.all([receive(transition), receive(transition)]);
        assert.equal(results[0].applied,true);
        assert.deepEqual(results[1],results[0]);
        assert.equal(await receipts(),1);
        await assert.rejects(receive({...transition,pieces:[{...transition.pieces[0],name:'other'},transition.pieces[1]]}),/already identifies/u);
        assert.equal((await receive(update)).applied,true);
        await assert.rejects(receive({...update,end:4000,committedOutputId:'phase:3'}),/Unconfirmed/u);
        assert.equal(await receipts(),2);
        enabled = false;
        assert.deepEqual(await receive(transition),results[0]);
        const found = await pool.query('SELECT name,duration,end_time FROM segments WHERE machine=$1 ORDER BY start_time',[machine]);
        assert.deepEqual(found.rows.map(row => { return [row.name,row.duration,row.end_time.getTime()]; }),
            [['working',2,3000],['idle',0,5000]]);
    });

    it('allows an explicit restart once and leaves the certified prefix untouched', async function() {
        const machine = randomUUID();
        const old = new Date(1000).toISOString();
        const row = {machine,name:'idle',type:'segment',kind:'phase',start:1000,end:1000,duration:0};
        const legacy = segmentRecipient(url,pool,{phaseAnchors:new Map([[machine,old]])}).dispatch;
        await legacy.accept(decodeSegmentBody(row));
        const receive = committedPhaseSink(pool,{anchors:{[machine]:new Date(3000).toISOString()},
            restartFrom:{[machine]:old},authorize() { return true; }});
        const open = {...row,start:5000,end:5000,name:'working',committedOutputId:'restart'};
        assert.throws(() => { receive({...open,start:2000,end:2000}); },/Unconfirmed/u);
        assert.equal((await receive(open)).applied,true);
        await assert.rejects(receive({...open,start:8000,end:8000,committedOutputId:'again'}),/Unconfirmed/u);
        const {rows} = await pool.query('SELECT name,start_time,end_time FROM segments WHERE machine=$1 ORDER BY start_time',[machine]);
        assert.deepEqual(rows.map(item => { return [item.name,item.start_time.getTime(),item.end_time.getTime()]; }),
            [['idle',1000,1000],['working',5000,5000]]);
    });

    it('keeps deferred Supervisor observations readable until admitted to canonical historical work', async function() {
        const { default: lateObservationSource } = await import('../../src/infrastructure/persistence/pg/lateObservationSource.js');
        const task = randomUUID();
        const source = lateObservationSource(pool);
        await pool.query(`INSERT INTO classifier_late_input(task_id,event_id,channel,time_ms,value)
            VALUES ($1,'sample','channel',12345,0.2)`, [task]);
        const pending = [{ eventId: 'sample', channel: 'channel', timeMs: 12345, value: 0.2 }];
        assert.deepEqual(await source.pending(task, 32), pending);
        assert.deepEqual(await source.pending(task, 32), pending);
        await source.delivered(task, 'sample');
        assert.deepEqual(await source.pending(task, 32), []);
        assert.equal((await pool.query('SELECT event_id FROM classifier_late_input WHERE task_id=$1', [task])).rowCount, 1);
    });

    it('reads active geometry, retired ancestry and markup at one canonical position', async function() {
        const { default: segmentStateArchive } = await import('../../src/infrastructure/persistence/pg/segmentStateArchive.js');
        const archive = segmentStateArchive(pool);
        const targetId = randomUUID();
        const root = { segmentId: 'root', revision: 1, start: 10, end: 40, state: 'stopped', predecessorIds: [], retired: false };
        const mark = { annotationId: 'cause', segmentId: 'root', revision: 1, start: 15, end: 35, value: 'inspection' };
        const current = { ...root, segmentId: 'current', start: 20, predecessorIds: ['root'] };
        await archive.apply({ targetId, commandId: 'import', position: 1, segments: [root], markup: [mark] });
        await archive.apply({ targetId, commandId: 'split', position: 2,
            segments: [{ ...root, revision: 2, retired: true }, current], markup: [] });
        const range = await archive.timelineSnapshot(targetId, { from: 20, to: 25 });
        assert.equal(range.position, 2);
        assert.deepEqual(range.segments, [current]);
        assert.deepEqual(range.lineage.map(({ segmentId }) => { return segmentId; }).sort(), ['current', 'root']);
        assert.deepEqual(range.markup, [mark]);
        assert.deepEqual(await archive.timelineSnapshot(targetId, { segmentId: 'root' }),
            { position: 2, segments: [], lineage: [], markup: [] });
        assert.deepEqual((await archive.timelineSnapshot(targetId, { latest: true })).segments, [current]);
    });

    it('serializes canonical archive replays and retains annotations and retired segment identities', async function() {
        const {default:segmentStateArchive} = await import('../../src/infrastructure/persistence/pg/segmentStateArchive.js');
        const archive = segmentStateArchive(pool);
        const targetId = randomUUID();
        const segmentId = randomUUID();
        const annotationId = randomUUID();
        const segment = {segmentId,revision:1,start:3000,end:9000,state:'stopped',predecessorIds:[],retired:false};
        const initial = {targetId,commandId:'create',position:1,segments:[segment],markup:[]};
        const reason = {annotationId,segmentId,revision:1,start:3000,end:7000,value:'inspection'};
        const annotate = {targetId,commandId:'annotate',position:2,segments:[],markup:[reason]};
        assert.equal(await archive.position(targetId),0);
        await assert.rejects(archive.apply(annotate),{code:'ARCHIVE_POSITION_GAP'});
        assert.deepEqual((await Promise.all([archive.apply(initial),archive.apply(initial)])).sort(),[false,true]);
        assert.equal(await archive.apply(annotate),true);
        const moved = {...segment,revision:2,start:1000};
        await archive.apply({targetId,commandId:'move',position:3,segments:[moved],markup:[]});
        assert.deepEqual(await archive.listSegments(targetId,{from:500,to:1000}),[]);
        assert.deepEqual(await archive.listSegments(targetId,{from:8999,to:10000}),[moved]);
        const retired = {...moved,revision:3,retired:true};
        await archive.apply({targetId,commandId:'retire',position:4,segments:[retired],markup:[]});
        assert.equal(await archive.position(targetId),4);
        assert.deepEqual(await archive.listSegments(targetId,{from:1000,to:9000}),[]);
        assert.deepEqual(await archive.readSegment(targetId,segmentId),retired);
        assert.equal(await archive.apply(initial),false);
        await assert.rejects(archive.apply({...initial,segments:[{...segment,start:2000}]}),{code:'ARCHIVE_EVENT_CONFLICT'});
        const markup = await pool.query('SELECT document FROM segment_state_archive_markup WHERE target_id=$1',[targetId]);
        assert.deepEqual(markup.rows,[{document:reason}]);
        const journal = await pool.query('SELECT event FROM segment_state_archive_journal WHERE target_id=$1 AND position=1',[targetId]);
        assert.deepEqual(journal.rows,[{event:initial}]);
    });

    it('rolls back the canonical archive journal and cursor if an entity projection fails', async function() {
        const {default:segmentStateArchive} = await import('../../src/infrastructure/persistence/pg/segmentStateArchive.js');
        const archive = segmentStateArchive(pool);
        const targetId = randomUUID();
        const segmentId = randomUUID();
        const invalid = {targetId,position:1,commandId:'create',segments:[],
            markup:[{annotationId:randomUUID(),revision:1,segmentId,start:3000,end:6000,value:'orphan'}]};
        await assert.rejects(archive.apply(invalid),{code:'23503'});
        assert.equal(await archive.position(targetId),0);
        const segment = {segmentId,revision:1,start:3000,end:null,state:'stopped',predecessorIds:[],retired:false};
        assert.equal(await archive.apply({...invalid,segments:[segment],markup:[]}),true);
        assert.deepEqual(await archive.listSegments(targetId,{from:6000,to:9000}),[segment]);
        assert.equal(await archive.readSegment(randomUUID(),segmentId),null);
    });

    it('durably admits reordered canonical deliveries and publishes one coherent archive snapshot after catch-up', async function() {
        const {default:segmentStateArchive} = await import('../../src/infrastructure/persistence/pg/segmentStateArchive.js');
        const archive = segmentStateArchive(pool);
        const targetId = randomUUID();
        const segmentId = randomUUID();
        const initial = {segmentId,revision:1,start:3000,end:null,state:'stopped',predecessorIds:[],retired:false};
        const updated = {...initial,revision:2,start:2000,end:7000};
        const annotation = {annotationId:randomUUID(),segmentId,revision:1,start:3000,end:6000,value:'reason'};
        const first = {targetId,position:1,commandId:'create',segments:[initial],markup:[]};
        const second = {targetId,position:2,commandId:'adjust',segments:[updated],markup:[]};
        const third = {targetId,position:3,commandId:'annotate',segments:[],markup:[annotation]};
        const window = {from:2000,to:9000};
        assert.deepEqual(await archive.receive(third),{position:0,duplicate:false});
        assert.deepEqual(await archive.receive(second),{position:0,duplicate:false});
        const restarted = segmentStateArchive(pool);
        assert.deepEqual(await restarted.receive(third),{position:0,duplicate:true});
        await assert.rejects(restarted.receive({...third,position:4}),{code:'ARCHIVE_EVENT_CONFLICT'});
        await assert.rejects(restarted.receive({...third,commandId:'conflict'}),{code:'ARCHIVE_EVENT_CONFLICT'});
        assert.deepEqual(await restarted.context(targetId,window),{position:0,segments:[]});
        assert.deepEqual(await restarted.receive(first),{position:3,duplicate:false});
        assert.deepEqual(await restarted.context(targetId,window),{position:3,segments:[updated]});
        assert.deepEqual(await restarted.receive(first),{position:3,duplicate:true});
        await assert.rejects(restarted.receive({...third,position:4}),{code:'ARCHIVE_EVENT_CONFLICT'});
        const pending = await pool.query('SELECT position FROM segment_state_archive_inbox WHERE target_id=$1',[targetId]);
        assert.deepEqual(pending.rows,[]);
    });

    it('installs a certified complete target over missing journal positions and applies the retained successor',async function() {
        const {default:segmentStateArchive} = await import('../../src/infrastructure/persistence/pg/segmentStateArchive.js');
        const {exportSegmentSnapshot} = await import('../../src/application/segmentState/segmentSnapshot.js');
        const archive = segmentStateArchive(pool);
        const {privateKey,publicKey} = generateKeyPairSync('ed25519');
        const targetId = randomUUID();
        const sourceId = 'trusted-edge';
        const archived = {segmentId:randomUUID(),revision:1,start:1000,end:3000,state:'off',retired:false,predecessorIds:[]};
        const saved = {...archived,revision:2,retired:true};
        const next = {segmentId:randomUUID(),revision:1,start:2000,end:null,state:'off',retired:false,predecessorIds:[saved.segmentId]};
        const deletion = {annotationId:randomUUID(),segmentId:saved.segmentId,revision:2,start:1000,end:2000,value:null};
        const first = {targetId,position:1,commandId:'before-gap',segments:[archived],markup:[]};
        const following = {targetId,position:6,commandId:'after-snapshot',segments:[{...next,revision:2,end:4000}],markup:[]};
        await archive.receive(first);
        assert.deepEqual(await archive.receive(following),{position:1,duplicate:false});
        const store = {readSnapshot() { return {position:5,segments:[saved,next],markup:[deletion]}; }};
        const snapshot = await exportSegmentSnapshot({store,sourceId,privateKey})(targetId);
        assert.deepEqual(await archive.installSnapshot(snapshot,{targetId,sourceId,publicKey,minimumPosition:4}),{status:'installed',position:6});
        assert.deepEqual(await archive.installSnapshot(snapshot,{targetId,sourceId,publicKey,minimumPosition:4}),{status:'stale',position:6});
        assert.deepEqual(await archive.readSegment(targetId,archived.segmentId),saved);
        assert.deepEqual(await archive.readSegment(targetId,next.segmentId),following.segments[0]);
        const notes = await pool.query('SELECT document FROM segment_state_archive_markup WHERE target_id=$1',[targetId]);
        assert.deepEqual(notes.rows,[{document:deletion}]);
        assert.deepEqual(await archive.receive({...first,position:3,commandId:'retained-replay'}),{position:6,duplicate:true});
        await assert.rejects(archive.receive({...first,commandId:'changed-known-receipt'}),{code:'ARCHIVE_EVENT_CONFLICT'});
        const incomplete = {readSnapshot() { return {position:7,segments:[],markup:[]}; }};
        const lost = await exportSegmentSnapshot({store:incomplete,sourceId,privateKey})(targetId);
        await assert.rejects(archive.installSnapshot(lost,{targetId,sourceId,publicKey,minimumPosition:7}),{code:'SNAPSHOT_IDENTITY_LOST'});
        assert.equal(await archive.position(targetId),6);
    });

    it('commits the valid archive prefix and durably blocks on an impossible buffered projection', async function() {
        const {default:segmentStateArchive} = await import('../../src/infrastructure/persistence/pg/segmentStateArchive.js');
        const archive = segmentStateArchive(pool);
        const targetId = randomUUID();
        const segmentId = randomUUID();
        const segment = {segmentId,revision:1,start:3000,end:null,state:'stopped',predecessorIds:[],retired:false};
        const first = {targetId,position:1,commandId:'create',segments:[segment],markup:[]};
        const invalid = {targetId,position:2,commandId:'annotate',segments:[],markup:[{
            annotationId:randomUUID(),revision:1,segmentId:randomUUID(),start:3000,end:6000,value:'orphan'
        }]};
        const third = {targetId,position:3,commandId:'close',segments:[{...segment,revision:2,end:9000}],markup:[]};
        await archive.receive(invalid);
        await archive.receive(third);
        const blocked = {position:2,code:'ARCHIVE_MARKUP_SEGMENT_MISSING'};
        assert.deepEqual(await archive.receive(first),{position:1,duplicate:false,blocked});
        assert.deepEqual(await archive.readSegment(targetId,segmentId),segment);
        assert.deepEqual(await segmentStateArchive(pool).receive(invalid),{position:1,duplicate:true,blocked});
        await assert.rejects(archive.receive({...invalid,markup:[]}),{code:'ARCHIVE_EVENT_CONFLICT'});
        const journal = await pool.query('SELECT position FROM segment_state_archive_journal WHERE target_id=$1',[targetId]);
        assert.deepEqual(journal.rows,[{position:'1'}]);
        const pending = await pool.query(`SELECT position,event,projection_error FROM segment_state_archive_inbox
            WHERE target_id=$1 ORDER BY position`,[targetId]);
        assert.deepEqual(pending.rows,[{position:'2',event:invalid,projection_error:blocked.code},
            {position:'3',event:third,projection_error:null}]);
    });

    it('records a bounded archive diagnostic when a buffered interval violates its range constraint', async function() {
        const {default:segmentStateArchive} = await import('../../src/infrastructure/persistence/pg/segmentStateArchive.js');
        const archive = segmentStateArchive(pool);
        const targetId = randomUUID();
        const first = {targetId,position:1,commandId:'first',segments:[],markup:[]};
        const reversed = {segmentId:randomUUID(),revision:1,start:3000,end:2000,state:'stopped',predecessorIds:[],retired:false};
        await archive.receive({...first,position:2,commandId:'invalid-range',segments:[reversed]});
        assert.deepEqual(await archive.receive(first),{position:1,duplicate:false,
            blocked:{position:2,code:'ARCHIVE_SEGMENT_RANGE_INVALID'}});
        assert.equal(await archive.readSegment(targetId,reversed.segmentId),null);
    });

    it('commits queued outputs after a lease handover and rejects a superseded generation', async function() {
        const machine = randomUUID();
        const enabled = segmentRecipient(url,pool,{acceptProcessorOutputs:true}).dispatch;
        const disabled = segmentRecipient(url,pool,{}).dispatch;
        const phase = {machine,type:'segment',name:'running',start:1000,end:2000,duration:1};
        const first = decodeSegmentBody({...phase,processorOutput:{outputId:'first',generation:7}});
        const second = decodeSegmentBody({...phase,start:2000,end:3000,processorOutput:{outputId:'second',generation:8}});
        await pool.query('INSERT INTO classifier_generation(machine,generation) VALUES($1,8)', [machine]);
        await assert.rejects(disabled.accept(first), /disabled/u);
        const prior = await enabled.accept(first);
        assert.equal(prior.applied,true);
        assert.equal((await enabled.accept(second)).applied,true);
        assert.deepEqual(await enabled.accept(first),prior);
        await assert.rejects(enabled.accept(decodeSegmentBody({...phase,processorOutput:{outputId:'stale',generation:7}})),
            {writeCode:'STALE_OWNER'});
        await assert.rejects(enabled.accept(decodeSegmentBody({...phase,processorOutput:{outputId:'future',generation:9}})),
            {writeCode:'STALE_OWNER'});
        await assert.rejects(enabled.accept(decodeSegmentBody({...phase,name:'off',processorOutput:{outputId:'first',generation:8}})),
            {writeCode:'OUTPUT_CONFLICT'});
    });

    it('moves an annotated phase by hours while leaving a phase that merely touches the range alone', async function() {
        const machine = randomUUID();
        const {dispatch} = segmentRecipient(url,pool,{acceptProcessorOutputs:true});
        const row = (start,end,name = 'stopped') => { return {start,end,name,duration:(end-start)/1000}; };
        const old = row(10800000,14400000);
        const expanded = row(3600000,14400000);
        await pool.query(`INSERT INTO segments(machine,kind,name,start_time,end_time,duration,tags,properties)
            VALUES($1,'phase','running',to_timestamp(0),to_timestamp(3600),3600,null,null),
                ($1,'phase','stopped',to_timestamp(10800),to_timestamp(14400),3600,$2,$3)`,
        [machine,'["operator"]','{"reason":"maintenance"}']);
        const command = decodeSegmentBody({machine,type:'phase-correction',expected:[old],pieces:[expanded],
            processorOutput:{outputId:'extend-start'}});
        const applied = await dispatch.accept(command);
        assert.deepEqual(await dispatch.accept(command),applied);
        const {rows} = await pool.query(
            'SELECT start_time,end_time,tags,properties FROM segments WHERE machine=$1 ORDER BY start_time',[machine]);
        assert.deepEqual(rows.map(record => { return [record.start_time.getTime(),record.end_time.getTime()]; }),
            [[0,3600000],[3600000,14400000]]);
        assert.deepEqual(JSON.parse(rows[1].tags),['operator']);
        assert.deepEqual(JSON.parse(rows[1].properties),{reason:'maintenance'});
    });

    it('notifies timeline subscribers after a committed range correction only once', async function() {
        const machine = randomUUID();
        const reader = await pool.connect();
        const writer = segmentRecipient(url,pool,{acceptProcessorOutputs:true}).dispatch;
        const notices = [];
        const capture = event => { notices.push(event.payload); };
        const old = {name:'stopped',start:3000,end:9000,duration:6};
        try {
            reader.on('notification',capture);
            await reader.query('LISTEN scada_phase_correction');
            await writer.accept(decodeSegmentBody({machine,type:'segment',...old,processorOutput:{outputId:'seed'}}));
            const moved = {...old,start:1000,duration:8};
            const correction = decodeSegmentBody({machine,type:'phase-correction',expected:[old],pieces:[moved],
                processorOutput:{outputId:'range-change'}});
            await writer.accept(correction);
            await writer.accept(correction);
            await reader.query('SELECT 1');
            assert.deepEqual(notices,[machine]);
        } finally {
            reader.off('notification',capture);
            await reader.query('UNLISTEN scada_phase_correction');
            reader.release();
        }
    });

    it('replicates a shifted start together with its tombstone and ignores older replays', async function() {
        const machine = randomUUID();
        const writer = segmentRecipient(url,pool,{
            acceptProcessorOutputs:true,processorReplica:{exchange:'history',routingKey:''}
        }).dispatch;
        const old = {name:'stopped',start:3000,end:9000,duration:6};
        const moved = {...old,start:1000,duration:8};
        const initial = {machine,type:'segment',...old,processorOutput:{outputId:'before-move'}};
        await writer.accept(decodeSegmentBody(initial));
        const before = [];
        const after = [];
        await deliverHistoryReplica(pool,item => { before.push(JSON.parse(item.body)); });
        await writer.accept(decodeSegmentBody({machine,type:'phase-correction',expected:[old],pieces:[moved],
            processorOutput:{outputId:'after-move'}}));
        await deliverHistoryReplica(pool,item => { after.push(JSON.parse(item.body)); });
        assert.deepEqual(before[0].phaseCoverage,[[3000,9000]]);
        assert.equal(after[0].type,'timeline-correction');
        assert.deepEqual(after[0].phaseCoverage,[[1000,9000]]);
        assert.equal(after[0].timelineChanges.filter(change => { return change.row === null; }).length,1);
        const schema = `move_${randomUUID().replaceAll('-','')}`;
        await pool.query(`CREATE SCHEMA ${schema};
            CREATE TABLE ${schema}.segments (LIKE public.segments INCLUDING ALL);
            CREATE TABLE ${schema}.timeline_replica_positions (LIKE public.timeline_replica_positions INCLUDING ALL);
            CREATE TABLE ${schema}.timeline_replica_coverage (LIKE public.timeline_replica_coverage INCLUDING ALL);
            CREATE TABLE ${schema}.user_decisions (LIKE public.user_decisions INCLUDING ALL);
            CREATE TABLE ${schema}.segment_write_receipts (LIKE public.segment_write_receipts INCLUDING ALL)`);
        const archive = new pg.Pool({connectionString:url,options:`-c search_path=${schema}`});
        try {
            const replica = segmentRecipient(url,archive,{acceptReplicaSegments:true}).dispatch;
            await replica.accept(decodeSegmentBody(after[0]));
            await replica.accept(decodeSegmentBody(before[0]));
            const {phaseCoverage,...legacy} = before[0];
            assert.ok(phaseCoverage);
            assert.equal((await replica.accept(decodeSegmentBody({...legacy,committedOutputId:'old-legacy-copy'}))).applied,false);
            await replica.accept(decodeSegmentBody(after[0]));
            const {rows} = await archive.query('SELECT start_time,end_time FROM segments WHERE machine=$1',[machine]);
            assert.deepEqual(rows.map(row => { return [row.start_time.getTime(),row.end_time.getTime()]; }),[[1000,9000]]);
        } finally {
            await archive.end();
            await pool.query(`DROP SCHEMA ${schema} CASCADE`);
        }
    });

    it('rejects an ambiguous operator annotation on a split or merge without changing the range', async function() {
        const {dispatch} = segmentRecipient(url,pool,{acceptProcessorOutputs:true});
        const row = (start,end,name = 'stopped') => { return {start,end,name,duration:(end-start)/1000}; };
        const original = [row(1000,9000)];
        const divided = [row(1000,4000),row(4000,5000,'running'),row(5000,9000)];
        await Promise.all([[original,divided],[divided,original]].map(async ([expected,pieces]) => {
            const machine = randomUUID();
            await pool.query(`INSERT INTO segments(machine,kind,name,start_time,end_time,duration,tags)
                SELECT $1,'phase',item.name,to_timestamp(item.start/1000.0),to_timestamp(item."end"/1000.0),
                    item.duration,CASE WHEN item.start=1000 THEN '["operator"]' END
                FROM jsonb_to_recordset($2::jsonb) AS item(name text,start int,"end" int,duration float)`,
            [machine,JSON.stringify(expected)]);
            const command = decodeSegmentBody({machine,type:'phase-correction',expected,pieces,
                processorOutput:{outputId:'ambiguous'}});
            await assert.rejects(dispatch.accept(command),{writeCode:'PHASE_CORRECTION_CONFLICT'});
            const {rows} = await pool.query('SELECT start_time FROM segments WHERE machine=$1 ORDER BY start_time',[machine]);
            assert.deepEqual(rows.map(record => { return record.start_time.getTime(); }),
                expected.map(record => { return record.start; }));
        }));
    });

    it('keeps newer closed coverage, preserves archive exteriors and audits displaced operator annotations', async function() {
        const machine = randomUUID();
        const {dispatch} = segmentRecipient(url,pool,{acceptReplicaSegments:true});
        await pool.query(`INSERT INTO segments(machine,kind,name,start_time,end_time,duration,tags,properties)
            VALUES ($1,'phase','stopped',to_timestamp(1),to_timestamp(12),11,$2,$3)`,
        [machine,'["archive-reason"]','{"operator_note":"retain"}']);
        const send = (from,to,name,position) => {
            const startTime = new Date(from).toISOString();
            return dispatch.accept(decodeSegmentBody({machine,type:'timeline-correction',phaseCoverage:[[from,to]],
                committedOutputId:`closed-coverage-${position}`,timelineChanges:[{
                    origin:'01234567-89ab-cdef-0123-456789abcdef',position:String(position),kind:'phase',startTime,
                    row:{machine,kind:'phase',name,start_time:startTime,end_time:new Date(to).toISOString(),
                        updated_at:startTime,duration:(to-from)/1000}
                }]}));
        };
        assert.equal((await send(6000,9000,'running',20)).applied,true);
        assert.equal((await send(2000,10000,'maintenance',10)).applied,true);
        assert.equal((await send(7000,8000,'stale',5)).applied,false);
        assert.equal((await send(6000,9000,'running',20)).applied,true);
        const {rows} = await pool.query(
            'SELECT name,start_time,end_time,tags FROM segments WHERE machine=$1 ORDER BY start_time',[machine]);
        assert.deepEqual(rows.map(row => {
            return [row.name,row.start_time.getTime(),row.end_time.getTime(),JSON.parse(row.tags)];
        }),[['stopped',1000,2000,['archive-reason']],['maintenance',2000,6000,null],['running',6000,9000,null],
            ['maintenance',9000,10000,null],['stopped',10000,12000,['archive-reason']]]);
        const audit = await pool.query('SELECT payload FROM user_decisions WHERE machine=$1 ORDER BY start_time',[machine]);
        const displaced = audit.rows.map(row => { return JSON.parse(row.payload); }).filter(event => {
            return event.phase.start === '1970-01-01T00:00:01.000Z' && event.phase.end === '1970-01-01T00:00:12.000Z';
        });
        assert.equal(displaced.length,1);
        assert.deepEqual(displaced[0].annotation.tags,['archive-reason']);
        assert.deepEqual(displaced[0].annotation.properties,{operator_note:'retain'});
    });

    it('applies older closed coverage only before a newer open replica phase', async function() {
        const machine = randomUUID();
        const {dispatch} = segmentRecipient(url,pool,{acceptReplicaSegments:true});
        const send = (from,to,name,position) => {
            const startTime = new Date(from).toISOString();
            const row = {machine,kind:'phase',name,start_time:startTime,end_time:new Date(to).toISOString(),
                updated_at:startTime,duration:(to-from)/1000};
            return dispatch.accept(decodeSegmentBody({machine,type:'segment',committedOutputId:`open-order-${position}`,
                ...(from < to && {phaseCoverage:[[from,to]]}),
                timelineChange:{origin:'01234567-89ab-cdef-0123-456789abcdef',position:String(position),kind:'phase',startTime,row}}));
        };
        assert.equal((await send(6000,6000,'running',20)).applied,true);
        assert.equal((await send(2000,10000,'stopped',10)).applied,true);
        const {rows} = await pool.query(
            'SELECT name,start_time,end_time,duration FROM segments WHERE machine=$1 ORDER BY start_time',[machine]);
        assert.deepEqual(rows.map(row => { return [row.name,row.start_time.getTime(),row.end_time.getTime(),row.duration]; }),
            [['stopped',2000,6000,4],['running',6000,6000,0]]);
    });

    it('converges when an old-format closed replica arrives before or after its covered replacement', async function() {
        const {dispatch} = segmentRecipient(url,pool,{acceptReplicaSegments:true});
        const origin = '01234567-89ab-cdef-0123-456789abcdef';
        async function replay(order) {
            const machine = randomUUID();
            const deliveries = [[0,20000,'stopped'],[5000,10000,'running']].map(([from,to,name],index) => {
                const startTime = new Date(from).toISOString();
                return decodeSegmentBody({machine,type:'segment',committedOutputId:`mixed-format-${index}`,
                    ...(index === 1 && {phaseCoverage:[[from,to]]}),timelineChange:{origin,position:String(index+1),kind:'phase',startTime,
                        row:{machine,kind:'phase',name,start_time:startTime,end_time:new Date(to).toISOString(),
                            duration:(to-from)/1000,updated_at:startTime}}});
            });
            for (const index of order) {
                // eslint-disable-next-line no-await-in-loop
                assert.equal((await dispatch.accept(deliveries[index])).applied,true);
            }
            const {rows} = await pool.query('SELECT name,start_time,end_time FROM segments WHERE machine=$1 ORDER BY start_time',[machine]);
            return rows.map(row => { return [row.name,row.start_time.getTime(),row.end_time.getTime()]; });
        }
        const expected = [['stopped',0,5000],['running',5000,10000],['stopped',10000,20000]];
        assert.deepEqual(await replay([0,1]),expected);
        assert.deepEqual(await replay([1,0]),expected);
    });

    it('keeps a newer open archive tail when recovering an old-format exterior', async function() {
        const machine = randomUUID();
        const {dispatch} = segmentRecipient(url,pool,{acceptReplicaSegments:true});
        const origin = '01234567-89ab-cdef-0123-456789abcdef';
        const send = (from,to,name,position,covered = false) => {
            const startTime = new Date(from).toISOString();
            return dispatch.accept(decodeSegmentBody({machine,type:'segment',committedOutputId:`archive-tail-${position}`,
                ...(covered && {phaseCoverage:[[from,to]]}),timelineChange:{origin,position:String(position),kind:'phase',startTime,
                    row:{machine,kind:'phase',name,start_time:startTime,end_time:new Date(to).toISOString(),
                        duration:(to-from)/1000,updated_at:startTime}}}));
        };
        await send(15000,15000,'running',3);
        await send(5000,10000,'maintenance',2,true);
        assert.equal((await send(0,20000,'stopped',1)).applied,true);
        const {rows} = await pool.query('SELECT name,start_time,end_time FROM segments WHERE machine=$1 ORDER BY start_time',[machine]);
        assert.deepEqual(rows.map(row => { return [row.name,row.start_time.getTime(),row.end_time.getTime()]; }),
            [['stopped',0,5000],['maintenance',5000,10000],['stopped',10000,15000],['running',15000,15000]]);
    });

    it('records sealed replay conflicts without changing annotated geometry', async function() {
        const machine = randomUUID();
        const {dispatch} = segmentRecipient(url,pool,{acceptProcessorOutputs:true});
        const original = {start:1000,end:9000,duration:8,name:'stopped'};
        await pool.query(`INSERT INTO segments(machine,kind,name,start_time,end_time,duration,tags)
            VALUES($1,'phase','stopped',to_timestamp(1),to_timestamp(9),8,'["operator"]')`,[machine]);
        const body = {machine,type:'phase-correction',sealedReplay:true,expected:[original],
            pieces:[{...original,name:'running'}],processorOutput:{outputId:'sealed-conflict'}};
        const command = decodeSegmentBody(body);
        const outcome = {applied:false,rejected:'PHASE_CORRECTION_CONFLICT'};
        assert.deepEqual(await dispatch.accept(command),outcome);
        assert.deepEqual(await dispatch.accept(command),outcome);
        const {rows} = await pool.query('SELECT name,tags FROM segments WHERE machine=$1',[machine]);
        assert.deepEqual(rows,[{name:'stopped',tags:'["operator"]'}]);
    });

    it('routes a lagging retag by both phase bounds and refuses to guess after a split', async function() {
        const machine = randomUUID();
        const {dispatch} = segmentRecipient(url,pool,{});
        const send = (start,end) => {
            return dispatch.accept(decodeSegmentBody({
                machine,type:'retag',name:'stopped',start,end,duration:(end-start)/1000,tags:['operator']
            }));
        };
        await pool.query(`INSERT INTO segments(machine,kind,name,start_time,end_time,duration)
            VALUES($1,'phase','stopped',to_timestamp(1),to_timestamp(9),8)`,[machine]);
        await send(3e3,9e3);
        const moved = await pool.query('SELECT tags FROM segments WHERE machine=$1',[machine]);
        assert.deepEqual(JSON.parse(moved.rows[0].tags),['operator']);
        await pool.query('UPDATE segments SET end_time=to_timestamp(4),duration=3 WHERE machine=$1',[machine]);
        await pool.query(`INSERT INTO segments(machine,kind,name,start_time,end_time,duration)
            VALUES($1,'phase','stopped',to_timestamp(6),to_timestamp(9),3)`,[machine]);
        await assert.rejects(send(3000,9000),{writeCode:'PHASE_REFERENCE_CONFLICT'});
    });

    it('joins proven recovered phases behind the live tail without erasing operator cuts', async function() {
        const {dispatch} = segmentRecipient(url,pool,{acceptProcessorOutputs:true});
        await Promise.all([false,true].map(async annotated => {
            const machine = randomUUID();
            const phase = (name,start,end,metadata = {}) => {
                return {machine,type:'segment',name,start,end,duration:(end-start)/1000,...metadata,
                    processorOutput:{outputId:`phase-${start}-${end}`}};
            };
            const live = phase('active',4000,6000);
            const tail = phase('idle',7000,9000);
            const recovered = phase('active',1000,3000);
            await dispatch.accept(decodeSegmentBody(live));
            await dispatch.accept(decodeSegmentBody(tail));
            await dispatch.accept(decodeSegmentBody(recovered));
            if (annotated) {
                await pool.query('UPDATE segments SET tags=$2 WHERE machine=$1 AND start_time=to_timestamp(4)',
                    [machine,'["operator"]']);
            }
            const join = decodeSegmentBody(phase('active',1000,6000,
                {recoveredJoin:{leftEnd:3000,rightStart:4000}}));
            const result = await dispatch.accept(join);
            assert.equal(result.applied,true);
            assert.deepEqual(await dispatch.accept(join),result);
            const {rows} = await pool.query(
                'SELECT start_time,end_time,tags FROM segments WHERE machine=$1 ORDER BY start_time',[machine]);
            assert.deepEqual(rows.map(row => { return [row.start_time.getTime(),row.end_time.getTime()]; }),
                annotated ? [[1000,3000],[4000,6000],[7000,9000]] : [[1000,6000],[7000,9000]]);
            if (annotated) { assert.deepEqual(JSON.parse(rows[1].tags),['operator']); }
        }));
    });

    it('advances a recovered historical end while retaining the next phase', async function() {
        const machine = randomUUID();
        const {dispatch} = segmentRecipient(url,pool,{acceptProcessorOutputs:true});
        const recorded = (name,start,end,recoveredTail = false) => {
            return decodeSegmentBody({machine,type:'segment',name,start,end,duration:(end-start)/1000,
                ...(recoveredTail ? {recoveredTail} : {}),processorOutput:{outputId:`phase-${start}-${end}`}});
        };
        await dispatch.accept(recorded('idle',7000,9000));
        await dispatch.accept(recorded('active',1000,3000,true));
        await dispatch.accept(recorded('active',1000,6000,true));
        await dispatch.accept(recorded('active',1000,4000,true));
        const {rows} = await pool.query(
            'SELECT start_time,end_time FROM segments WHERE machine=$1 ORDER BY start_time',[machine]);
        assert.deepEqual(rows.map(row => { return [row.start_time.getTime(),row.end_time.getTime()]; }),
            [[1000,6000],[7000,9000]]);
    });

    it('corrects a range once, keeps operator annotations and writes replica tombstones', async function() {
        const machine = randomUUID();
        const phaseAnchors = new Map([[machine,new Date(1000).toISOString()]]);
        const {dispatch} = segmentRecipient(url,pool,{
            acceptProcessorOutputs:true, processorReplica:{exchange:'history',routingKey:''},phaseAnchors
        });
        const row = (name,start,end,duration) => {
            return {name,start,end,duration,properties:{calculated:String(end)}};
        };
        const expected = [row('active',1000,3000,2),row('idle',3000,5000,2),row('active',5000,5500,0)];
        const pieces = [row('active',1000,4000,3),row('idle',4000,5000,1),expected.at(-1)];
        await pool.query(`INSERT INTO segments(machine,kind,name,start_time,end_time,duration,properties,tags)
            SELECT $1,'phase',item.name,to_timestamp(item.start/1000.0),to_timestamp(item."end"/1000.0),
                item.duration,CASE WHEN item.start=1000 THEN '{"calculated":"3000","note":"retained"}'
                ELSE item.properties::text END,CASE WHEN item.start=1000 THEN '["operator"]' END
            FROM jsonb_to_recordset($2::jsonb) AS item(name text,start int,"end" int,duration float,properties jsonb)`,
        [machine,JSON.stringify(expected)]);
        const body = {machine,type:'phase-correction',expected,pieces};
        const correction = decodeSegmentBody({...body,processorOutput:{outputId:'correction'}});
        const confirmed = await dispatch.accept(correction);
        assert.equal(confirmed.applied,true);
        assert.deepEqual(await dispatch.accept(correction),confirmed);
        const {rows:timeline} = await pool.query(
            'SELECT start_time,end_time,tags,properties FROM segments WHERE machine=$1 ORDER BY start_time',[machine]);
        assert.deepEqual(timeline.map(r => { return [r.start_time.getTime(),r.end_time.getTime()]; }),
            [[1000,4000],[4000,5000],[5000,5500]]);
        assert.deepEqual(JSON.parse(timeline[0].properties),{calculated:'4000',note:'retained'});
        assert.deepEqual(JSON.parse(timeline[0].tags),['operator']);
        const relayed = [];
        assert.deepEqual(await deliverHistoryReplica(pool,item => { relayed.push(JSON.parse(item.body)); }),
            {found:true,error:null});
        assert.equal(relayed[0].type,'timeline-correction');
        const deleted = relayed[0].timelineChanges.find(item => { return item.row === null; });
        assert.equal(Date.parse(deleted.startTime),3000);
        assert.ok(relayed[0].timelineChanges.every(item => { return item.origin; }));
        assert.deepEqual(await deliverHistoryReplica(pool,() => {}),{found:false,error:null});
        const archiveSchema = 'correction_archive';
        await pool.query(`CREATE SCHEMA ${archiveSchema};
            CREATE TABLE ${archiveSchema}.segments (LIKE public.segments INCLUDING ALL);
            CREATE TABLE ${archiveSchema}.timeline_replica_positions (LIKE public.timeline_replica_positions INCLUDING ALL);
            CREATE TABLE ${archiveSchema}.timeline_replica_coverage (LIKE public.timeline_replica_coverage INCLUDING ALL);
            CREATE TABLE ${archiveSchema}.user_decisions (LIKE public.user_decisions INCLUDING ALL);
            CREATE TABLE ${archiveSchema}.segment_write_receipts (LIKE public.segment_write_receipts INCLUDING ALL)`);
        const archive = new pg.Pool({ connectionString:url,options:`-c search_path=${archiveSchema}` });
        try {
            await archive.query(`INSERT INTO segments(machine,kind,name,start_time,end_time,duration)
                SELECT $1,'phase',item.name,to_timestamp(item.start/1000.0),to_timestamp(item."end"/1000.0),item.duration
                FROM jsonb_to_recordset($2::jsonb) AS item(name text,start int,"end" int,duration float)`,
            [machine,JSON.stringify(expected)]);
            const archived = segmentRecipient(url,archive,{acceptReplicaSegments:true,phaseAnchors}).dispatch;
            const received = decodeSegmentBody(relayed[0]);
            assert.equal((await archived.accept(received)).applied,true);
            assert.equal((await archived.accept(received)).applied,true);
            const {rows:copied} = await archive.query(
                'SELECT start_time,end_time,tags,properties FROM segments WHERE machine=$1 ORDER BY start_time',[machine]);
            assert.deepEqual(copied,timeline);
        } finally { await archive.end(); }
        const gap = decodeSegmentBody({...body,expected:pieces,
            pieces:[pieces[0],{...pieces[1],start:4100,duration:0.9},pieces[2]],processorOutput:{outputId:'gap'}});
        await assert.rejects(dispatch.accept(gap),{writeCode:'PHASE_CORRECTION_CONFLICT'});
        const stale = decodeSegmentBody({...body,processorOutput:{outputId:'stale'}});
        await assert.rejects(dispatch.accept(stale),{writeCode:'PHASE_CORRECTION_CONFLICT'});
        const protectedRemoval = decodeSegmentBody({...body,expected:pieces,pieces:pieces.slice(1),processorOutput:{outputId:'protected'}});
        await assert.rejects(dispatch.accept(protectedRemoval),{writeCode:'PHASE_CORRECTION_CONFLICT'});
    });

    it('does not create another start inside an earlier phase hidden by a shorter one', async function() {
        const machine = randomUUID();
        const start = 1700000000000;
        await pool.query(`INSERT INTO segments(machine,kind,name,start_time,end_time,duration)
            VALUES ($1,'phase','running',$2,$3,8),($1,'phase','running',$4,$5,1)`,
        [machine,new Date(start),new Date(start+8000),new Date(start+2000),new Date(start+3000)]);
        const rows = await historyAbsorb(pool,machine,[decodeSegmentBody({
            machine,type:'segment',name:'running',start:start+5000,end:start+6000,duration:1
        })]);
        assert.deepEqual(rows.map(row => { return new Date(row.start_time).getTime(); }),[start]);
    });

    it('checks a real lease and revision, and returns committed receipts after operator edits', async function() {
        const machine = randomUUID();
        const recipient = segmentRecipient(url, pool, {});
        const owner = await pool.connect();
        try {
            await owner.query("SELECT pg_advisory_lock(hashtext('scada-classify'),hashtext($1))", [machine]);
            await owner.query('INSERT INTO classifier_generation(machine,generation,holder_pid) VALUES($1,8,pg_backend_pid())', [machine]);
            const first = { machine, type: 'segment', name: 'running', start: 1000, end: 2000, duration: 1, tags: ['original'] };
            const {revision} = await recipient.live.revision(machine);
            const fence = { outputId: 'output-1', generation: 8, revision };
            const replica = segmentRecipient(url,pool,{acceptReplicaSegments:true});
            assert.deepEqual(await replica.dispatch.accept(decodeSegmentBody({...first,committedOutputId:'output-1'})),
                {applied:false});
            await assert.rejects(recipient.live.apply({...first, fence:{...fence, generation: 7}}), {writeCode:'STALE_OWNER'});
            await assert.rejects(recipient.live.apply({...first, fence:{...fence, generation: undefined}}), {writeCode:'STALE_OWNER'});
            const confirmed = await recipient.live.apply({...first, fence});
            assert.deepEqual(confirmed, {applied:true,...await recipient.live.revision(machine)});
            await pool.query('UPDATE segments SET tags=$2 WHERE machine=$1', [machine, '["operator"]']);
            assert.deepEqual(await recipient.live.apply({...first, fence}), confirmed);
            await assert.rejects(recipient.live.apply({...first, name:'other', fence}), {writeCode:'OUTPUT_CONFLICT'});
            await assert.rejects(recipient.live.apply({...first, fence:{...fence, outputId: 'output-2'}}), {writeCode:'REVISION_CONFLICT'});
            const {rows:[row]} = await pool.query('SELECT name,tags FROM segments WHERE machine=$1', [machine]);
            assert.deepEqual(row, {name:'running', tags:'["operator"]'});
        } finally {
            await owner.query('SELECT pg_advisory_unlock_all()');
            owner.release();
        }
        const {revision} = await recipient.live.revision(machine);
        const next = { machine, name:'idle', start:2000,end:3000,duration:1 };
        await assert.rejects(recipient.live.apply({...next, fence:{outputId:'output-2',generation:8,revision}}), {writeCode:'STALE_OWNER'});
        assert.deepEqual(await recipient.live.apply({...next, fence:{outputId:'output-2',revision}}),
            {applied:true,...await recipient.live.revision(machine)});
    });

    it('treats local and remote broker redelivery as the same durable outcome', async function() {
        const machine = randomUUID();
        const owner = segmentRecipient(url,pool,{});
        const recipient = segmentRecipient(url,pool,{acceptReplicaSegments:true});
        const command = { machine,type:'segment',name:'running',start:1000,end:2000,duration:1 };
        const relay = decodeSegmentBody({...command,committedOutputId:'replicated-output'});
        assert.deepEqual(await owner.dispatch.accept(relay),{applied:false});
        assert.deepEqual(await owner.live.revision(machine),{revision:'0'});
        const confirmed = await recipient.dispatch.accept(relay);
        assert.deepEqual(confirmed,{applied:true,...await recipient.live.revision(machine)});
        await pool.query('UPDATE segments SET tags=$2 WHERE machine=$1',[machine,'["operator"]']);
        const before = await recipient.live.revision(machine);
        assert.deepEqual(await recipient.dispatch.accept(relay),confirmed);
        assert.deepEqual(await owner.dispatch.accept(relay),confirmed);
        assert.deepEqual(await recipient.live.revision(machine),before);
        assert.deepEqual(await recipient.live.apply({...command,
            fence:{outputId:'replicated-output',revision:before.revision}}),confirmed);
    });

    it('retains operator metadata and clears processor-owned properties on anchored phases', async function() {
        const machine = randomUUID();
        const recipient = segmentRecipient(url, pool, {
            phaseAnchors: new Map([[machine,new Date(1000).toISOString()]]), processorProperties: ['processor_status']
        });
        const pending = {machine,type:'segment',name:'running',start:1000,end:2000,duration:0};
        const {revision:initial} = await recipient.live.revision(machine);
        await recipient.live.apply({...pending,properties:{phase_revision:'1',processor_status:'2'},
            fence:{outputId:'pending',revision:initial}});
        await pool.query('UPDATE segments SET tags=$2,properties=$3 WHERE machine=$1',
            [machine,'["operator"]','{"phase_revision":"1","note":"checked","processor_status":"2"}']);
        const {revision} = await recipient.live.revision(machine);
        await recipient.live.apply({...pending,end:2100,options:['stale-options'],properties:{phase_revision:'2',note:'stale'},
            fence:{outputId:'restored',revision}});
        const {rows:[row]} = await pool.query('SELECT tags,properties,options FROM segments WHERE machine=$1',[machine]);
        assert.deepEqual(JSON.parse(row.tags),['operator']);
        assert.deepEqual(JSON.parse(row.properties),{phase_revision:'2',note:'checked'});
        assert.equal(row.options,null);
    });

    it('keeps a history result after its work claim advances and rejects live and operator races', async function() {
        const machine = randomUUID();
        const id = randomUUID();
        const token = randomUUID();
        const time = Date.now()-100000;
        const store = historyPg(pool);
        await pool.query('INSERT INTO history_work(id,machine,token,from_ms,until_ms) VALUES($1,$2,$3,$4,$5)',
            [id,machine,token,time,time+1000]);
        const first = await store.context(machine,time,time+1000,0);
        const item = {name:'running',start_time:new Date(time),end_time:new Date(time+1000),duration:1};
        const fence = {outputId:'history-output'};
        const claim = {...first.context,workToken:token,revision:first.revision,fence};
        const {live} = segmentRecipient(url,pool,{});
        const {revision} = await live.revision(machine);
        await live.apply({machine,type:'segment',name:'running',start:time,end:time+1000,duration:1,
            fence:{outputId:'live-output',revision}});
        await assert.rejects(store.commit(machine,id,[item],claim),{writeCode:'REVISION_CONFLICT'});
        const afterLive = await store.context(machine,time,time+1000,0);
        await pool.query('UPDATE segments SET tags=$2 WHERE machine=$1',[machine,'["operator"]']);
        await assert.rejects(store.commit(machine,id,[item],{...claim,revision:afterLive.revision}),{writeCode:'REVISION_CONFLICT'});
        const current = await store.context(machine,time,time+1000,0);
        const verified = {...current.context,workToken:token,revision:current.revision,fence};
        assert.deepEqual(await store.commit(machine,id,[item],verified),{applied:true});
        assert.deepEqual(await store.commit(machine,id,[item],verified),{applied:true});
        const {rows:[row]} = await pool.query('SELECT tags FROM segments WHERE machine=$1',[machine]);
        assert.deepEqual(JSON.parse(row.tags),['operator']);
    });

    it('returns committed revisions through the authenticated HTTP endpoint', async function() {
        const {live:liveSegments} = segmentRecipient(url,pool,{});
        const api = createEdgeApi({liveSegments},{token:'fence-check',metricsEnabled:false});
        const server = createServer((req,res) => { return api.handle(req,res); });
        await new Promise(resolve => { server.listen(0,'127.0.0.1',resolve); });
        const base = `http://127.0.0.1:${server.address().port}/v1/history`;
        const headers = {Authorization:'Bearer fence-check','Content-Type':'application/json'};
        const machine = randomUUID();
        function submit(outputId, revision) {
            const body = {machine,type:'segment',name:'running',start:1000,end:2000,duration:1,
                fence:{outputId,revision}};
            return fetch(`${base}/live-apply`,{method:'POST',headers,body:JSON.stringify(body)});
        }
        try {
            const revisionPath = `${base}/live-revision?machine=${machine}`;
            assert.equal((await fetch(revisionPath)).status,403);
            const {revision} = await (await fetch(revisionPath,{headers})).json();
            const first = await submit('first',revision);
            assert.equal(first.status,200);
            const confirmed = await first.json();
            assert.notEqual(confirmed.revision,revision);
            const stale = await submit('second',revision);
            assert.equal(stale.status,409);
            assert.equal((await stale.json()).error.code,'REVISION_CONFLICT');
            const next = await submit('second',confirmed.revision);
            assert.equal(next.status,200);
            assert.equal((await next.json()).applied,true);
        } finally {
            await new Promise((resolve,reject) => {
                server.close(error => { if (error) { reject(error); } else { resolve(); } });
            });
        }
    });
});
