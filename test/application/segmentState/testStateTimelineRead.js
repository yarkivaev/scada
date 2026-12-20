import assert from 'node:assert/strict';
import { canonicalTimelineRead, etcdSegmentStore, segmentAuthority } from '../../../src/application/segmentState/index.js';
import memoryEtcd from '../../helpers/memoryEtcd.js';

const targetId = 'kiln/phase';
function phase(start, end) { return { start, end, state: 'on' }; }

describe('indexed segment state timeline', () => {
    it('reads overlaps, changed starts, inherited markup and latest from the same state', async () => {
        const { call } = memoryEtcd();
        const store = etcdSegmentStore(call, { indexed: true });
        const authority = segmentAuthority(store);
        const writer = await store.claimTarget(targetId);
        const markup = await store.claimMarkup();
        const { segmentIds: [first, second] } = await authority.commit({ targetId, commandId:'seed', expectedRevision:0,
            segments:[phase(-100,100),phase(2,4),phase(8,null)] }, { writer });
        const read = canonicalTimelineRead({ archive:store, targetId });
        assert.deepEqual((await read.list({from:4,to:8})).map(row => { return row.segmentId; }),[first]);
        assert.equal((await read.latest())[0].start_time.getTime(),8);
        await authority.commit({ targetId, commandId:'move', expectedRevision:1,
            segments:[{ ...phase(5,6), segmentId:second, expectedRevision:1 }] }, { writer });
        assert.equal((await read.list({from:4,to:8})).length,2);
        await authority.commit({ targetId, commandId:'label', expectedRevision:2,
            markup:[{ segmentId:first, expectedSegmentRevision:1, start:-100, end:100, value:'test' }] }, { writer, markup });
        assert.deepEqual((await read.rowById(first)).tags,['test']);
        await authority.commit({ targetId, commandId:'replace', expectedRevision:3,
            retire:[{segmentId:first,expectedRevision:1}], segments:[{...phase(-100,100),predecessorIds:[first]}] },{writer});
        assert.equal(await read.rowById(first),null);
        const snapshot = await store.timelineSnapshot(targetId,{from:-50,to:2});
        assert.equal(snapshot.position,4);
        assert.equal(snapshot.segments.length,1);
        assert.equal(snapshot.lineage.length,2);
        assert.equal(snapshot.markup.length,1);
    });
});

describe('indexed timeline consistency', () => {
    it('does not accept a partial index after changing configuration', async () => {
        const {call} = memoryEtcd();
        const old = etcdSegmentStore(call);
        const writer = await old.claimTarget(targetId);
        await segmentAuthority(old).commit({targetId,commandId:'old',expectedRevision:0,segments:[phase(0,2)]},{writer});
        const next = etcdSegmentStore(call,{indexed:true});
        await assert.rejects(next.timelineSnapshot(targetId,{latest:true}),{code:'INDEX_GENERATION_MISMATCH'});
        await assert.rejects(segmentAuthority(next).commit({
            targetId,commandId:'new',expectedRevision:1,segments:[phase(3,4)]
        },{writer}),{code:'INDEX_GENERATION_MISMATCH'});
    });

    it('restarts at a fresh head after compaction and pins every read to the same MVCC revision', async () => {
        const memory = memoryEtcd();
        let compacted = false;
        let heads = 0;
        async function call(route,request) {
            if (route === '/v3/kv/range' && !request.revision) { heads += 1; }
            if (route === '/v3/kv/range' && request.revision && !compacted) {
                compacted = true;
                throw Object.assign(new Error('Control request rejected'),{gatewayCode:11});
            }
            if (request.success && !request.compare.length && heads) {
                for (const item of request.success) { assert.equal(item.request_range.revision,'3'); }
            }
            return memory.call(route,request);
        }
        const store = etcdSegmentStore(call,{indexed:true});
        const writer = await store.claimTarget(targetId);
        await segmentAuthority(store).commit({targetId,commandId:'one',expectedRevision:0,segments:[phase(1,9)]},{writer});
        heads = 0;
        const snapshot = await store.timelineSnapshot(targetId,{from:0,to:10});
        assert.equal(snapshot.position,1);
        assert.equal(heads,2);
    });

    it('keeps paging across equal ends and removes retired points from both indexes',async () => {
        const {call} = memoryEtcd();
        const store = etcdSegmentStore(call,{indexed:true});
        const writer = await store.claimTarget(targetId);
        const authority = segmentAuthority(store);
        for (let i=0;i<4;i += 1) {
            const segments = Array.from({length:30},(_unused,j) => { return phase(i*30+j,500); });
            // eslint-disable-next-line no-await-in-loop
            await authority.commit({targetId,commandId:String(i),expectedRevision:i,segments},{writer});
        }
        const {segments} = await store.timelineSnapshot(targetId,{from:400,to:500});
        assert.deepEqual(segments.map(row => { return row.start; }),Array.from({length:120},(_unused,i) => { return i; }));
        await authority.commit({targetId,commandId:'retire',expectedRevision:4,
            retire:[{segmentId:segments[119].segmentId,expectedRevision:1}]},{writer});
        assert.equal((await store.timelineSnapshot(targetId,{latest:true})).segments[0].start,118);
        assert.equal((await store.timelineSnapshot(targetId,{from:400,to:500})).segments.length,119);
    });
});

describe('indexed identity adoption', () => {
    it('preserves imported identity on retries and prevents owner collisions or unprivileged adoption', async () => {
        const {call} = memoryEtcd();
        const store = etcdSegmentStore(call,{indexed:true});
        const authority = segmentAuthority(store);
        const writer = await store.claimTarget(targetId);
        const importId = '7b93b160-4608-4a18-8088-2eaec26c968d';
        const command = {targetId,commandId:'import',expectedRevision:0,segments:[{...phase(3,7),importId}]};
        await assert.rejects(authority.commit(command,{writer}),{code:'IMPORT_NOT_ALLOWED'});
        const tokens = {writer, allowImport:true};
        const receipt = await authority.commit(command,tokens);
        assert.deepEqual(receipt.segmentIds,[importId]);
        assert.deepEqual(await authority.commit(command,tokens),receipt);
        await assert.rejects(authority.commit({...command,commandId:'other',expectedRevision:1},tokens),
            {code:'IDENTITY_IN_USE'});
        assert.equal((await store.readTarget(targetId)).revision,1);
    });
});
