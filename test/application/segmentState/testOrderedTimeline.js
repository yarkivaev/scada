import assert from 'node:assert/strict';
import { confirmPrefix, orderedAssignments, orderedTimeline, prepareChange } from '../../../src/application/segmentState/index.js';

const targetId = 'oven/phase';
const first = { worker: 'a', epoch: 1, lease: '11', revision: '1' };
const next = { worker: 'b', epoch: 2, lease: '12', revision: '2' };
function fixture() {
    let control = { live: true, owner: null, pending: [], epoch: 0 };
    const done = []; const pending = new Map(); const commits = [];
    const tx = {
        current() { return control; },
        control(value) { control = value; },
        stage(offset,value) { pending.set(offset,value); },
        staged(offset) { return pending.get(offset); },
        finish(entry,result) { done.push([entry.id,result]); pending.delete(entry.offset); },
        revision() { return commits.length; },
        receipt(id) { return commits.find(row => { return row.command.commandId === id; })?.receipt; },
        commit(change) { commits.push(change); }
    };
    function send(message,role='controller') { return orderedTimeline(tx,{targetId,...message},role,pending.size+1); }
    assert.equal(send({type:'grant',next:first}),'GRANTED');
    return {send,done,commits,current:()=>{return {targetId,...control};}};
}
async function proposal(id, owner=first) {
    const store = {readTarget(){return {revision:0};}};
    const change = await prepareChange(store,{targetId,commandId:id,expectedRevision:0,
        segments:[{start:10,end:null,state:'off'}]},'worker');
    return {type:'propose',id,change,owner};
}

describe('ordered timeline grants and bounded batches',function(){
    for(const type of ['revoke','transfer']){
        it(`fences pending and delayed work on ${type}`,async()=>{
            const {send,current,commits,done}=fixture();
            assert.equal(send(await proposal('before'),'worker'),'PENDING');
            const batch=await confirmPrefix(current(),()=>{return first;});
            assert.equal(send({type,owner:first,next},'worker'),'FORBIDDEN');
            assert.equal(send({type,owner:first,next}),type==='revoke'?'REVOKED':'GRANTED');
            assert.equal(send(batch,'validator'),'FENCED');
            assert.deepEqual(done,[['before','FENCED']]);
            assert.equal(send(await proposal('late'),'worker'),'FENCED');
            if(type==='revoke'){
                assert.equal(send({type:'grant',next:first}),'STALE_GRANT');
                assert.equal(send({type:'grant',next}),'GRANTED');
            }
            assert.equal(send({type:'revoke',owner:first}),'STALE_GRANT');
            assert.equal(send(await proposal('fresh',next),'worker'),'PENDING');
            assert.equal(send(await confirmPrefix(current(),()=>{return next;}),'validator'),'CONFIRMED');
            assert.equal(commits.length,1);
            assert.equal(commits[0].command.commandId,'fresh');
        });
    }
    it('keeps one prefix immutable, blocks stale inputs and stops dependent work',async()=>{
        const {send,current,commits,done}=fixture();
        send(await proposal('a'),'worker');
        const snapshot=current();
        await assert.rejects(confirmPrefix(snapshot,()=>{return next;}),{code:'FENCED'});
        const batch=await confirmPrefix(snapshot,()=>{return first;});
        send(await proposal('b'),'worker');
        send(await proposal('c'),'worker');
        assert.equal(send(batch,'validator'),'CONFIRMED');
        assert.equal(send(batch,'validator'),'STALE_BATCH');
        assert.equal(send(await confirmPrefix(current(),()=>{return first;}),'validator'),'CONFLICT');
        assert.deepEqual(done,[['a','ACCEPTED'],['b','STALE_TARGET'],['c','RECALCULATE']]);
        assert.equal(commits.length,1);
    });
});

import { generateKeyPairSync } from 'node:crypto';
import { signedEntry, verifiedEntry } from '../../../src/infrastructure/messaging/rabbitmq/orderedStream.js';

describe('ordered timeline signatures', function(){
    it('binds stream incarnation, target, signer and payload',function(){
        const {publicKey,privateKey}=generateKeyPairSync('ed25519');
        const trusted=new Map([['key',{publicKey,role:'controller',targets:[targetId]}]]);
        const envelope=signedEntry('v1',{id:'key',privateKey},{type:'grant',targetId,next:first});
        assert.equal(verifiedEntry('v1',trusted,envelope).role,'controller');
        assert.throws(()=>{verifiedEntry('v2',trusted,envelope);},{code:'UNTRUSTED_MESSAGE'});
        envelope.entry.next.epoch=42;
        assert.throws(()=>{verifiedEntry('v1',trusted,envelope);},{code:'UNTRUSTED_MESSAGE'});
    });
});


describe('ordered control reconciliation', function(){
    it('checks one frozen prefix for all targets and refuses incomplete reads',async()=>{
        const sent=[];
        const current={targetId,owner:first,epoch:1,pending:[{id:'a',offset:1,digest:'old'}],live:true};
        const replica={current(){return current;}};
        const session={submit(signer,message){sent.push([signer,message]);}};
        let reads=0;
        const leases=new Map([[targetId,first]]);
        const loop=orderedAssignments({targets:[targetId],replica,session,controller:'control',validator:'verify',
            lookup(ids){
                reads+=1;
                assert.deepEqual(ids,[targetId]);
                current.pending.push({id:'b',offset:2,digest:'new'});
                return leases;
            }});
        await loop.tick();
        assert.equal(reads,1);
        assert.equal(sent[0][0],'verify');
        assert.equal(sent[0][1].entries.length,1);
        leases.clear();
        await assert.rejects(loop.tick(),/Incomplete/u);
        assert.equal(sent.length,1);
        leases.set(targetId,null);
        await loop.tick();
        assert.equal(sent[1][1].type,'revoke');
        leases.set(targetId,next);
        await loop.tick();
        assert.deepEqual(sent[2][1].next,next);
    });
});
