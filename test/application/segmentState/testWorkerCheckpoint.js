import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import memoryEtcd from '../../helpers/memoryEtcd.js';

const task = {machineId:'icht2',source:'amqp',runId:'live'};
const first = {targetId:'icht2/phase',task,generation:4,sessionId:'first-session'};
const initial = {revision:0,position:null,state:{tape:[]},pendingOutputs:[]};
const saved = {revision:1,position:9,state:{tape:[1,2]},pendingOutputs:[{id:'stable-output-1',value:{phase:'off'}}]};
let workerCheckpointStore;
let openEdgeWorkerCheckpoint;
let workerCheckpointRoutes;

async function request(routes,action,body,authorization) {
    const input = Readable.from([Buffer.from(JSON.stringify(body))]);
    Object.assign(input,{url:`/v1/edge-checkpoint/${action}`,method:'POST',headers:{authorization}});
    const route = routes.find(item => { return item.matches(input); });
    let status;
    let result;
    await route.handle(input,{writeHead(value) { status = value; },end(value) { result = JSON.parse(value); }});
    return {status,...(result.error ? {code:result.error.code} : {body:result})};
}

describe('etcd Supervisor worker checkpoint', function() {
    before(async function() {
        ({default:workerCheckpointStore,openEdgeWorkerCheckpoint} = await import('../../../src/infrastructure/persistence/etcd/workerCheckpoint.js'));
        ({default:workerCheckpointRoutes} = await import('../../../src/infrastructure/http/edge/workerCheckpointRoutes.js'));
    });

    it('preserves its checkpoint across takeover and refuses the earlier generation after release', async function() {
        let assigned = 4;
        const store = workerCheckpointStore(memoryEtcd().call,{assigned({generation}) { return generation === assigned; }});
        assert.deepEqual(await store.claim({...first,checkpoint:initial}),{revision:0,checkpoint:initial});
        await store.commit({...first,expectedRevision:0,checkpoint:saved});
        await assert.rejects(store.claim({...first,sessionId:'second-session',checkpoint:initial}),{code:'STALE_OWNERSHIP'});
        assigned = 5;
        const replacement = {...first,generation:5,sessionId:'second-session'};
        assert.deepEqual(await store.claim({...replacement,checkpoint:initial}),{revision:1,checkpoint:saved});
        await assert.rejects(store.commit({...first,expectedRevision:1,checkpoint:{...saved,revision:2}}),{code:'STALE_OWNERSHIP'});
        assert.deepEqual(await store.release(first),{released:false});
        assert.deepEqual(await store.release(replacement),{released:true});
        assigned = 4;
        await assert.rejects(store.claim({...first,checkpoint:initial}),{code:'STALE_OWNERSHIP'});
        assigned = 5;
        assert.deepEqual(await store.claim({...replacement,sessionId:'next-session',checkpoint:initial}),{revision:1,checkpoint:saved});
    });

    it('retries an exact committed checkpoint and rejects conflicting content at its revision', async function() {
        const store = workerCheckpointStore(memoryEtcd().call,{assigned() { return true; }});
        await store.claim({...first,checkpoint:initial});
        const commit = {...first,expectedRevision:0,checkpoint:saved};
        assert.deepEqual(await store.commit(commit),{committed:true,revision:1});
        assert.deepEqual(await store.commit(commit),{committed:true,revision:1});
        await assert.rejects(store.commit({...commit,checkpoint:{...saved,state:{tape:[]}}}),{code:'CHECKPOINT_CONFLICT'});
        assert.deepEqual(await store.load(first),{revision:1,checkpoint:saved});
    });

    it('retains pending outputs while the session lease expires and refuses stale in-flight commits', async function() {
        const etcd = memoryEtcd();
        const leases = [];
        const store = workerCheckpointStore(async (path,body) => {
            const reply = await etcd.call(path,body);
            if (path === '/v3/lease/grant') { leases.push(reply.ID); }
            return reply;
        },{assigned() { return true; }});
        await store.claim({...first,checkpoint:initial});
        await store.commit({...first,expectedRevision:0,checkpoint:saved});
        etcd.atCommit(() => { etcd.revoke(leases.at(-1)); });
        await assert.rejects(store.commit({...first,expectedRevision:1,checkpoint:{...saved,revision:2}}),{code:'STALE_OWNERSHIP'});
        const replacement = {...first,sessionId:'new-session'};
        assert.deepEqual(await store.claim({...replacement,checkpoint:initial}),{revision:1,checkpoint:saved});
        await assert.rejects(store.renew(first),{code:'STALE_OWNERSHIP'});
        assert.deepEqual(await store.renew(replacement),{renewed:true});
    });

    it('advances a reserved producer generation with the owner, and scopes it to one worker task', async function() {
        const etcd = memoryEtcd();
        const store = workerCheckpointStore(etcd.call,{assigned() { return true; },
            producer:{targetId:first.targetId,task,producerTargetId:'icht2/supervisor-producer'}});
        const key = Buffer.from('/scada/segment-state/targets/icht2%2Fsupervisor-producer/head').toString('base64');
        const readWitness = async () => {
            const {kvs:[row]} = await etcd.call('/v3/kv/range',{key});
            return {value:JSON.parse(Buffer.from(row.value,'base64').toString()),version:row.mod_revision};
        };
        await store.claim({...first,checkpoint:initial});
        const original = await readWitness();
        assert.deepEqual(original.value,{revision:4,checkpoint:{generation:4}});
        await assert.rejects(store.claim({...first,generation:10,task:{...task,runId:'other'},checkpoint:initial}),{code:'STALE_OWNERSHIP'});
        await store.renew(first);
        await store.commit({...first,expectedRevision:0,checkpoint:saved});
        assert.deepEqual(await readWitness(),original);
        const replacement = {...first,generation:5,sessionId:'replacement'};
        await store.claim({...replacement,checkpoint:initial});
        assert.deepEqual((await readWitness()).value,{revision:5,checkpoint:{generation:5}});
    });

    it('refuses to start an edge checkpoint authority on the control etcd cluster', async function() {
        const call = async () => { return await Promise.resolve({header:{cluster_id:'123'}}); };
        await assert.rejects(openEdgeWorkerCheckpoint({controlCall:call,stateCall:call,assigned() { return true; }}),
            {code:'SEGMENT_CONTROL_CLUSTER_SHARED'});
    });

    it('requires service authentication and an explicitly assigned target before writing', async function() {
        const store = workerCheckpointStore(memoryEtcd().call,{assigned() { return true; }});
        const routes = workerCheckpointRoutes({store,targetIds:[first.targetId],token:'checkpoint-service'});
        const input = {...first,checkpoint:initial};
        assert.deepEqual(await request(routes,'claim',input),{status:403,code:'FORBIDDEN'});
        const authorization = 'Bearer checkpoint-service';
        assert.deepEqual(await request(routes,'claim',{...input,targetId:'elsewhere'},authorization),{status:403,code:'FORBIDDEN'});
        assert.deepEqual(await request(routes,'claim',input,authorization),{status:200,body:{revision:0,checkpoint:initial}});
        assert.deepEqual(await request(routes,'load',{...first,sessionId:'unexpected'},authorization),{status:409,code:'STALE_OWNERSHIP'});
    });
});
