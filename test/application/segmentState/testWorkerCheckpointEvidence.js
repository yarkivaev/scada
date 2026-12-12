import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import workerCheckpointStore from '../../../src/infrastructure/persistence/etcd/workerCheckpoint.js';
import workerCheckpointRoutes from '../../../src/infrastructure/http/edge/workerCheckpointRoutes.js';
import memoryEtcd from '../../helpers/memoryEtcd.js';

const task = {machineId:'icht2',source:'amqp-classify',runId:'live'};
const owner = {targetId:'icht2/checkpoint',task,generation:4,sessionId:'first-session'};
const outputId = 'a'.repeat(64);
const event = {type:'segment',kind:'phase',machine:'icht2',name:'on',status:'pending',start:1000,end:1000,duration:0,
    processorOutput:{outputId,generation:4}};
const opening = {name:'on',start_time:'1970-01-01T00:00:01Z',end_time:'1970-01-01T00:00:01Z',duration:0};
const pending = {id:{task:{taskId:'icht2',inputId:'amqp-classify',runId:'live'},position:0,index:0},
    value:{publication:{admitted:true,rows:[opening]}}};
const initial = {revision:0,position:null,state:{},pendingOutputs:[]};
const saved = {revision:1,position:0,state:{},pendingOutputs:[pending]};
const producer = {targetId:owner.targetId,task,producerTargetId:'icht2/producer',evidencePrefix:'/fixture/checkpoint/outputs'};
const input = {...owner,outputId,position:0,index:0,event};

async function storeWithPending(call, checkpoint = saved) {
    const store = workerCheckpointStore(call,{producer,assigned() { return true; }});
    await store.claim({...owner,checkpoint:initial});
    await store.commit({...owner,expectedRevision:0,checkpoint});
    return store;
}

function proofKey() { return Buffer.from(`${producer.evidencePrefix}/${outputId}`).toString('base64'); }

async function storedProof(call) {
    const {kvs} = await call('/v3/kv/range',{key:proofKey()});
    return kvs[0] ? JSON.parse(Buffer.from(kvs[0].value,'base64').toString()) : null;
}

async function postEvidence(store, body, authorization) {
    const inputStream = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(inputStream,{url:'/v1/edge-checkpoint/evidence',method:'POST',headers:{authorization}});
    const routes = workerCheckpointRoutes({store,targetIds:[owner.targetId],token:'edge-checkpoint-fixture'});
    const route = routes.find(item => { return item.matches(inputStream); });
    let status;
    let result;
    await route.handle(inputStream,{writeHead(value) { status = value; },end(value) { result = JSON.parse(value); }});
    return {status,body:result};
}

function retryCommittedLease(call) {
    let doubled = 0;
    return async (path,body) => {
        if (path === '/v3/kv/txn' && doubled < 2 &&
            body.success.some(operation => { return operation.request_put?.lease; })) {
            doubled += 1;
            assert.equal((await call(path,body)).succeeded,true);
        }
        return await call(path,body);
    };
}

describe('Supervisor worker output evidence', function() {
    it('publishes authenticated proof only for the current durable pending output', async function() {
        const {call} = memoryEtcd();
        const store = await storeWithPending(call);
        assert.equal((await postEvidence(store,input)).status,403);
        assert.equal(await storedProof(call),null);
        await assert.rejects(store.evidence({...input,index:1}),{code:'CHECKPOINT_CONFLICT'});
        await assert.rejects(store.evidence({...input,event:{...event,start:500}}),{code:'BAD_REQUEST'});
        assert.deepEqual(await postEvidence(store,input,'Bearer edge-checkpoint-fixture'),{status:200,body:{certified:true}});
        const proof = await storedProof(call);
        assert.deepEqual(proof.coverage,{start:1000,end:null});
        assert.deepEqual(proof.checkpoint,{outputId,position:0,index:0});
        assert.deepEqual(proof.producerRevision,{targetId:'icht2/producer',expectedRevision:4});
        assert.equal(proof.bootstrapStart,1000);
    });

    it('attests the first published phase after input batches without phases and never boots again', async function() {
        const {call} = memoryEtcd();
        const firstPending = { ...pending, id: { ...pending.id, position: 3 } };
        const store = await storeWithPending(call, { ...saved, position: 3, pendingOutputs: [firstPending] });
        const first = { ...input, position: 3 };
        await store.evidence(first);
        assert.equal((await storedProof(call)).bootstrapStart, 1000);
        const laterId = 'd'.repeat(64);
        const later = { ...firstPending, id: { ...firstPending.id, position: 4 } };
        await store.commit({ ...owner, expectedRevision: 1, checkpoint: {
            ...saved, revision: 2, position: 4, pendingOutputs: [later]
        } });
        await store.evidence({ ...first, position: 4, outputId: laterId, event: {
            ...event, processorOutput: { ...event.processorOutput, outputId: laterId }
        } });
        const { kvs: [proof] } = await call('/v3/kv/range', {
            key: Buffer.from(`${producer.evidencePrefix}/${laterId}`).toString('base64')
        });
        assert.equal(Object.hasOwn(JSON.parse(Buffer.from(proof.value, 'base64')), 'bootstrapStart'), false);
    });

    it('refreshes an immutable output at the successor generation and fences the prior owner', async function() {
        const {call} = memoryEtcd();
        const store = await storeWithPending(call);
        await store.evidence(input);
        const second = {...owner,generation:5,sessionId:'other-session'};
        await store.claim({...second,checkpoint:initial});
        await assert.rejects(store.evidence(input),{code:'STALE_OWNERSHIP'});
        const replay = {...input,...second,event:{...event,processorOutput:{outputId,generation:5}}};
        assert.deepEqual(await store.evidence(replay),{certified:true});
        await assert.rejects(store.evidence({...replay,event:{...replay.event,different:'payload'}}),{code:'CHECKPOINT_CONFLICT'});
        assert.equal((await storedProof(call)).generation,5);
    });

    it('binds a continuous transition to the stored command without inferring an initial boundary', async function() {
        const {call} = memoryEtcd();
        const closed = {...event,status:'completed',name:'off',end:2000,duration:1};
        const open = {...event,start:2000,end:2300};
        delete closed.processorOutput;
        delete open.processorOutput;
        const transition = {type:'phase-transition',machine:'icht2',pieces:[closed,open]};
        const store = await storeWithPending(call,{...saved,pendingOutputs:[{...pending,value:{
            publication:{admitted:true,rows:[transition]}
        }}]});
        await store.evidence({...input,event:{...transition,processorOutput:event.processorOutput}});
        const proof = await storedProof(call);
        assert.deepEqual(proof.coverage,{start:1000,end:null});
        assert.equal(Object.hasOwn(proof,'bootstrapStart'),false);
    });

    it('certifies the preceding closed phase of an observed transition with a sampling gap', async function() {
        const {call} = memoryEtcd();
        const closed = {...opening,end_time:'1970-01-01T00:00:02Z',duration:1};
        const open = {...opening,name:'off',start_time:'1970-01-01T00:00:03Z',end_time:'1970-01-01T00:00:03Z'};
        const store = await storeWithPending(call,{...saved,pendingOutputs:[{...pending,value:{
            publication:{admitted:true,rows:[closed,open]}
        }}]});
        const closedId = 'b'.repeat(64);
        const closedEvent = {...event,end:2000,duration:1,status:'completed',processorOutput:{outputId:closedId,generation:4}};
        await store.evidence({...input,outputId:closedId,event:closedEvent});
        const {kvs:[closedProof]} = await call('/v3/kv/range',{key:Buffer.from(`${producer.evidencePrefix}/${closedId}`).toString('base64')});
        assert.equal(JSON.parse(Buffer.from(closedProof.value,'base64')).bootstrapStart,1000);
        await store.evidence({...input,event:{...event,name:'off',start:3000,end:3000}});
        const proof = await storedProof(call);
        assert.deepEqual(proof.predecessor,{state:'on',start:1000,end:2000});
        assert.equal(Object.hasOwn(proof,'bootstrapStart'),false);
    });

    it('certifies the saved gap closure and the next pending batch at position 95', async function() {
        const {call} = memoryEtcd();
        const recovered = {...opening,name:'off',end_time:'1970-01-01T00:00:02Z',duration:1,recoveredTail:true};
        const next = {...opening,name:'off',start_time:'1970-01-01T00:00:03Z',end_time:'1970-01-01T00:00:03Z'};
        const pendingOutputs = [recovered,next].map((row,index) => {
            return {id:{...pending.id,position:95,index},value:{publication:{admitted:true,rows:[row]}}};
        });
        const checkpoint = {...saved,position:95,pendingOutputs,state:{lastClosed:{left:[recovered]}}};
        const store = await storeWithPending(call,checkpoint);
        const closedId = 'c'.repeat(64);
        const closed = {...event,name:'off',end:2000,status:'completed',duration:1,recoveredTail:true,
            processorOutput:{outputId:closedId,generation:4}};
        const recovery = {...input,position:95,outputId:closedId,event:closed};
        await assert.rejects(store.evidence({...recovery,event:{...closed,recoveredTail:false}}),{code:'BAD_REQUEST'});
        assert.deepEqual(await store.evidence(recovery),{certified:true});
        assert.deepEqual(await store.evidence(recovery),{certified:true});
        await store.commit({...owner,expectedRevision:1,checkpoint:{...checkpoint,revision:2,pendingOutputs:[pendingOutputs[1]]}});
        await store.evidence({...input,position:95,index:1,event:{...event,name:'off',start:3000,end:3000}});
        assert.deepEqual((await storedProof(call)).predecessor,{state:'off',start:1000,end:2000});
    });

    it('certifies a still-open phase rejoined from two observed edges', async function() {
        const {call} = memoryEtcd();
        const recoveredJoin = {leftEnd:2000,rightStart:2500};
        const row = {...opening,end_time:'1970-01-01T00:00:02.500Z',recoveredJoin};
        const store = await storeWithPending(call,{...saved,pendingOutputs:[{...pending,value:{
            publication:{admitted:true,rows:[row]}
        }}]});
        await store.evidence({...input,event:{...event,end:2500,recoveredJoin}});
        const proof = await storedProof(call);
        assert.deepEqual(proof.recovery,{recoveredJoin});
        assert.deepEqual(proof.coverage,{start:1000,end:null});
        assert.equal(Object.hasOwn(proof,'bootstrapStart'),false);
    });

    it('retains independent correction coverage while refreshing its live producer generation', async function() {
        const {call} = memoryEtcd();
        const phase = {type:'segment',kind:'phase',machine:'icht2',name:'off',start:500,end:1000,status:'completed',duration:0.5};
        const correction = {type:'phase-correction',machine:'icht2',expected:[phase],pieces:[]};
        const store = await storeWithPending(call,{...saved,pendingOutputs:[{...pending,value:{
            publication:{admitted:true,rows:[correction]}
        }}]});
        const frame = {...input,event:{...correction,processorOutput:event.processorOutput}};
        assert.deepEqual(await store.evidence(frame),{certified:true});
        const proof = await storedProof(call);
        assert.equal(Object.hasOwn(proof,'coverage'),false);
        const coverage = {start:400,end:1000};
        await call('/v3/kv/txn',{compare:[],success:[{request_put:{key:proofKey(),
            value:Buffer.from(JSON.stringify({...proof,coverage})).toString('base64')}}],failure:[]});
        const second = {...owner,generation:5,sessionId:'replacement'};
        await store.claim({...second,checkpoint:initial});
        await store.evidence({...frame,...second,event:{...frame.event,processorOutput:{outputId,generation:5}}});
        assert.deepEqual((await storedProof(call)).coverage,coverage);
    });

    it('refuses a certification if its lease disappears before evidence CAS', async function() {
        const etcd = memoryEtcd();
        const store = await storeWithPending(etcd.call);
        etcd.atCommit(() => { etcd.revoke('1'); });
        await assert.rejects(store.evidence(input),{code:'STALE_OWNERSHIP'});
        assert.equal(await storedProof(etcd.call),null);
    });

    it('recognizes a lease CAS committed before a retry returned a failed comparison', async function() {
        const {call} = memoryEtcd();
        const store = workerCheckpointStore(retryCommittedLease(call),{assigned() { return true; }});
        assert.deepEqual(await store.claim({...owner,checkpoint:initial}),{revision:0,checkpoint:initial});
        assert.deepEqual(await store.renew(owner),{renewed:true});
        assert.deepEqual(await store.load(owner),{revision:0,checkpoint:initial});
    });
});
