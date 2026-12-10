import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import etcdSegmentStore from '../../../src/infrastructure/persistence/etcd/segmentStore.js';

const targetId = 'kiln/phase';
const sourceId = 'edge-quorum';
const prefix = '/fixture/targets/kiln%2Fphase';
const retired = {segmentId:'retired',revision:2,start:1000,end:3000,state:'off',retired:true,predecessorIds:[]};
const live = {segmentId:'live',revision:1,start:2000,end:null,state:'off',retired:false,predecessorIds:['retired']};
const deleted = {annotationId:'deleted-reason',segmentId:'retired',revision:2,start:1000,end:2000,value:null};
const retained = {position:7,segments:[retired,live],markup:[deleted]};
let exportSegmentSnapshot;
let verifySegmentSnapshot;

function encoded(value) { return Buffer.from(JSON.stringify(value)).toString('base64'); }

function authoritativeFixture({more = false} = {}) {
    const requests = [];
    const store = etcdSegmentStore(async (path,{success}) => {
        requests.push(path);
        assert.equal(path,'/v3/kv/txn');
        assert.deepEqual(success.map(({request_range:range}) => { return [Buffer.from(range.key,'base64').toString(),range.limit]; }),
            [[`${prefix}/head`,undefined],[`${prefix}/segments/`,'4'],[`${prefix}/annotations/`,'4']]);
        const responses = [[{revision:7}],retained.segments,retained.markup].map((items,index) => {
            return {response_range:{more:index === 1 && more,kvs:items.map(value => { return {value:encoded(value)}; })}};
        });
        return {succeeded:true,header:{revision:'91'},responses};
    },{prefix:'/fixture'});
    return {store,requests};
}

describe('certified full-target segment snapshots',function() {
    before(async function() {
        ({exportSegmentSnapshot,verifySegmentSnapshot} = await import('../../../src/application/segmentState/segmentSnapshot.js'));
    });

    it('signs one bounded authoritative transaction with segment and annotation tombstones',async function() {
        const {privateKey,publicKey} = generateKeyPairSync('ed25519');
        const {store,requests} = authoritativeFixture();
        const capture = exportSegmentSnapshot({store,sourceId,privateKey,limit:3});
        const envelope = await capture(targetId);
        const verified = verifySegmentSnapshot(envelope,{sourceId,targetId,publicKey,minimumPosition:6});
        assert.deepEqual(verified,{...retained,sourceId,targetId,version:1,coverage:'full-target'});
        assert.deepEqual(requests,['/v3/kv/txn']);
    });

    it('refuses an authoritative scan that cannot prove the complete bounded target',async function() {
        const {privateKey} = generateKeyPairSync('ed25519');
        const {store} = authoritativeFixture({more:true});
        await assert.rejects(exportSegmentSnapshot({store,sourceId,privateKey,limit:3})(targetId),{code:'SNAPSHOT_CAPACITY'});
    });

    it('rejects tampering, wrong origin, a scoped snapshot, and coverage before the required gap',async function() {
        const {privateKey,publicKey} = generateKeyPairSync('ed25519');
        const otherKey = generateKeyPairSync('ed25519').publicKey;
        const {store} = authoritativeFixture();
        const envelope = await exportSegmentSnapshot({store,sourceId,privateKey,limit:3})(targetId);
        const trust = {sourceId,targetId,publicKey,minimumPosition:6};
        assert.throws(() => { return verifySegmentSnapshot({...envelope,payload:{...envelope.payload,segments:[live]}},trust); });
        assert.throws(() => { return verifySegmentSnapshot(envelope,{...trust,publicKey:otherKey}); },{code:'SNAPSHOT_UNTRUSTED'});
        assert.throws(() => { return verifySegmentSnapshot(envelope,{...trust,sourceId:'different-quorum'}); },{code:'SNAPSHOT_SOURCE_MISMATCH'});
        assert.throws(() => { return verifySegmentSnapshot({...envelope,payload:{...envelope.payload,coverage:'range'}},trust); });
        assert.throws(() => { return verifySegmentSnapshot(envelope,{...trust,minimumPosition:8}); },{code:'SNAPSHOT_INSUFFICIENT_POSITION'});
    });
});
