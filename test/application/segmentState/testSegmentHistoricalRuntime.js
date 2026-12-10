import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import createRuntime from '../../../src/application/runtime/runtime.js';
import segmentAuthority from '../../../src/application/segmentState/segmentAuthority.js';
import segmentTargetRuntime from '../../../src/application/segmentState/segmentTargetRuntime.js';
import etcdHistoricalJobs from '../../../src/infrastructure/persistence/etcd/historicalJobs.js';
import etcdSegmentStore from '../../../src/infrastructure/persistence/etcd/segmentStore.js';
import memoryEtcd from '../../helpers/memoryEtcd.js';

let segmentHistoricalRuntime;
const targetId = 'kiln/phase';
const token = 'fixture-edge';
const request = {targetId,commandId:'late-1',range:{start:10,end:20},requiredContext:{start:0,end:30},
    requiredPosition:0,rulesVersion:'pilot-1',input:{reference:'observations/late-1'}};

function historicalStore() {
    const {call} = memoryEtcd();
    const markers = new Map();
    return etcdHistoricalJobs(async (path,body) => {
        if (body.range_end) {
            const start = Buffer.from(body.key,'base64');
            const end = Buffer.from(body.range_end,'base64');
            const kvs = [...markers.values()].filter(({key}) => {
                const address = Buffer.from(key,'base64');
                return Buffer.compare(address,start) >= 0 && Buffer.compare(address,end) < 0;
            });
            return {kvs};
        }
        const response = await call(path,body);
        if (response.succeeded) {
            for (const {request_put:put,request_delete_range:remove} of body.success) {
                if (put) { markers.set(put.key,{...put,create_revision:response.header.revision}); }
                if (remove) { markers.delete(remove.key); }
            }
        }
        return response;
    });
}

async function overHttp(routes,url,{method,headers,body}) {
    const input = Readable.from([Buffer.from(body)]);
    Object.assign(input,{method,url:new URL(url).pathname,headers:Object.fromEntries(new Headers(headers))});
    const route = routes.find(candidate => { return candidate.matches(input); });
    assert.ok(route);
    let output;
    const response = {writeHead(status,values) { output = {status,headers:values}; },end(text) { output.text = text; }};
    await route.handle(input,response);
    return new Response(output.text,output);
}

function targetRuntime() {
    const store = etcdSegmentStore(memoryEtcd().call);
    const authority = segmentAuthority(store);
    const transport = () => { return {start() {},stop() {},active() { return true; },health() { return {state:'running'}; },drain() {}}; };
    const binding = segmentTargetRuntime({async openState() { return {store,authority}; },confirmRoute() { return true; },
        recover() {},quarantine() {},transports:{command:transport,journal:transport}});
    const runtime = createRuntime({registry:binding.adapters});
    const spec = {adapter:'segment-target',targetId,command:{url:'stomp://localhost',destination:'/amq/queue/commands'},
        journal:{url:'amqp://localhost',exchange:'journal',routingKey:targetId}};
    return {binding,runtime,authority,activate(generation) {
        return runtime.apply({taskId:'phase',specVersion:1,generation,spec});
    }, deactivate(generation) { return runtime.remove({taskId:'phase',generation}); }};
}

describe('canonical historical runtime composition',function() {
    before(async function() {
        ({default:segmentHistoricalRuntime} = await import('../../../src/application/segmentState/segmentHistoricalRuntime.js'));
    });

    it('persists late input through a central outage and commits its frozen proposal only on the assigned edge',async function() {
        const {binding,runtime,authority,activate,deactivate} = targetRuntime();
        const edgeJobs = historicalStore();
        const centralJobs = historicalStore();
        let offline = true;
        let evaluations = 0;
        const network = {edge:null};
        const central = segmentHistoricalRuntime({role:'central',targetIds:[targetId],token:'fixture-central',jobs:centralJobs,
            edgeForTarget() { return {baseUrl:'http://edge.invalid',token,fetch(url,options) { return overHttp(network.edge.extraRoutes(),url,options); }}; },
            async readContext() { return {position:0,coverage:[{start:0,end:30}],segments:[]}; },
            async calculate() { evaluations += 1; return {segments:[{start:10,end:20,state:'off'}]}; }});
        function openEdge(coverage) {
            return segmentHistoricalRuntime({role:'edge',targetIds:[targetId],token,jobs:edgeJobs,targetRuntime:binding,coverage,
                central:{baseUrl:'http://central.invalid',token:'fixture-central',async fetch(url,options) {
                    if (offline) { throw new Error('central offline'); }
                    return await overHttp(central.extraRoutes(),url,options);
                }}});
        }
        const edge = openEdge(async () => { return []; });
        network.edge = edge;
        try {
            await activate(1);
            await Promise.all([edge.start(),central.start()]);
            assert.equal((await edge.route(request)).route,'central');
            await edge.drain();
            assert.equal((await edgeJobs.read(targetId,request.commandId)).status,'pending');
            assert.equal(await centralJobs.read(targetId,request.commandId),null);
            await edge.stop();
            offline = false;
            const restarted = openEdge(async () => { assert.fail('an admitted request cannot be reclassified'); });
            Object.assign(network,{edge:restarted});
            await restarted.start();
            assert.equal((await restarted.route(request)).route,'central');
            await restarted.drain();
            assert.equal((await edgeJobs.read(targetId,request.commandId)).status,'delivered');
            await deactivate(2);
            await central.drain();
            const waiting = await centralJobs.read(targetId,request.commandId);
            assert.equal(waiting.status,'pending');
            assert.ok(waiting.proposal.commandId);
            assert.equal((await authority.readTarget(targetId)).revision,0);
            await activate(3);
            await central.drain();
            const committed = await centralJobs.read(targetId,request.commandId);
            assert.equal(committed.status,'committed');
            assert.equal(committed.proposal.commandId,waiting.proposal.commandId);
            assert.equal(evaluations,1);
            assert.equal((await authority.readTarget(targetId)).revision,1);
        } finally { await Promise.all([network.edge.stop(),central.stop(),runtime.stop()]); }
    });

    it('requires an assigned local target for late admission and never lets history submit operator markup',async function() {
        const {binding,runtime,authority,activate} = targetRuntime();
        const history = segmentHistoricalRuntime({role:'edge',targetIds:[targetId],token,jobs:historicalStore(),
            targetRuntime:binding,async coverage() { return [{start:0,end:30}]; },central:{baseUrl:'http://central.invalid',token}});
        try {
            await history.start();
            await assert.rejects(history.route(request),{code:'HISTORICAL_TARGET_NOT_ASSIGNED'});
            await activate(1);
            assert.equal((await history.route(request)).route,'local');
            const {segmentIds:[segmentId]} = await binding.commit({targetId,commandId:'seed',expectedRevision:0,
                segments:[{start:0,end:30,state:'off'}]});
            const body = JSON.stringify({targetId,commandId:'operator-edit',expectedRevision:1,
                markup:[{segmentId,expectedSegmentRevision:1,start:10,end:20,value:'reason'}]});
            const address = 'http://edge.invalid/v1/segment-state/history/proposal';
            assert.equal((await overHttp(history.extraRoutes(),address,{method:'POST',headers:{},body})).status,403);
            assert.equal((await overHttp(history.extraRoutes(),address,{method:'POST',headers:{Authorization:`Bearer ${token}`},body})).status,503);
            assert.equal((await authority.readTarget(targetId)).revision,1);
        } finally { await Promise.all([history.stop(),runtime.stop()]); }
    });
});
