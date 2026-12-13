import assert from 'node:assert/strict';
import assignmentAgent from '../../../src/application/control/agent.js';
import createRuntime from '../../../src/application/runtime/runtime.js';
import etcdSegmentStore from '../../../src/infrastructure/persistence/etcd/segmentStore.js';
import segmentAuthority from '../../../src/application/segmentState/segmentAuthority.js';
import memoryEtcd from '../../helpers/memoryEtcd.js';

const targetId = 'kiln/phase';
const command = {url:'stomp://localhost',destination:'/amq/queue/canonical'};
const journal = {url:'amqp://localhost',exchange:'committed',routingKey:targetId};
const archive = {url:'amqp://localhost',queue:'archive'};
const edge = {adapter:'segment-target',targetId,command,journal,legacy:{queue:'legacy-supervisor'}};
const central = {adapter:'segment-archive',targetId,archive};
let segmentTargetRuntime;

function lifecycle(log,name) {
    let started = false;
    return {
        async start() { started = true; log.push(`start:${name}`); },
        async stop() { started = false; log.push(`stop:${name}`); },
        active() { return started; },
        health() { return {state:started ? 'running' : 'idle'}; },
        async drain(id) { log.push(`relay:${id}`); }
    };
}

function harness({routeReady = true} = {}) {
    const log = [];
    const { call } = memoryEtcd();
    const store = etcdSegmentStore(call);
    const authority = segmentAuthority(store);
    const transports = {
        command(options) { log.push(options.destination); return lifecycle(log,'command'); },
        journal() { return lifecycle(log,'journal'); },
        archive(options) { log.push(options.targetIds); return lifecycle(log,'archive'); }
    };
    const binding = segmentTargetRuntime({transports,archive:{receive() { assert.fail('unexpected archive write'); }},
        async openState() { return {store,authority}; },
        async confirmRoute(spec) { log.push(`witness:${spec.adapter}`); return routeReady; },
        async recover(id, head) { log.push(`recover:${id}:${head.revision}`); },
        quarantine() { assert.fail('unexpected rejection'); },
        legacyIngress(options) {
            log.push(options.commandDestination);
            return lifecycle(log,'legacy');
        }
    });
    const runtime = createRuntime({registry:binding.adapters});
    let desired = {generation:0,assignments:[]};
    const agent = assignmentAgent({nodeId:'fixture',runtime,validate:() => {},store:{
        async assignment() { return desired; }, async report() {}
    }});
    return {binding,log,store,runtime,
        async assign(spec) {
            const generation = desired.generation+1;
            desired = {generation,assignments:spec ? [{taskId:'fixture-segmentation',generation,specVersion:1,spec}] : []};
            await agent.tick();
        },
        async stop() { await agent.stop(); await runtime.stop(); }
    };
}

describe('assignment-driven canonical segment runtime',function() {
    before(async function() {
        ({default:segmentTargetRuntime} = await import('../../../src/application/segmentState/segmentTargetRuntime.js'));
    });

    it('restores a target before consuming commands and upstream legacy input and fences it on revocation',async function() {
        const work = harness();
        const {binding,log,store} = work;
        try {
            assert.equal(binding.visibility(targetId).state,'unassigned');
            await work.assign(edge);
            assert.equal(binding.visibility(targetId).state,'writable');
            assert.ok(binding.writerFor(targetId));
            assert.ok(log.indexOf(`recover:${targetId}:0`) < log.indexOf('start:command'));
            assert.ok(log.indexOf('start:command') < log.indexOf('start:legacy'));
            assert.equal(log.filter(value => { return value === command.destination; }).length,2);
            assert.ok(log.includes(`relay:${targetId}`));
            await work.assign(null);
            assert.equal(binding.visibility(targetId).state,'unassigned');
            assert.equal(binding.writerFor(targetId),null);
            assert.ok(log.indexOf('stop:legacy') < log.indexOf('stop:command'));
            assert.ok(await store.claimTarget(targetId));
        } finally { await work.stop(); }
    });

    it('exposes an assigned archive as read-only and never starts an unprepared edge route',async function() {
        const blocked = harness({routeReady:false});
        const replica = harness();
        try {
            await blocked.assign(edge);
            assert.equal(blocked.binding.writerFor(targetId),null);
            assert.equal(blocked.runtime.status().tasks[0].state,'failed');
            assert.deepEqual(blocked.log,['witness:segment-target']);
            await replica.assign(central);
            assert.equal(replica.binding.visibility(targetId).state,'read-only');
            assert.equal(replica.binding.writerFor(targetId),null);
            assert.deepEqual(replica.log,['witness:segment-archive',[targetId],'start:archive']);
            await replica.assign(null);
            assert.equal(replica.log.at(-1),'stop:archive');
        } finally { await Promise.all([blocked.stop(),replica.stop()]); }
    });

    it('reports an assigned standby ready to read while a different target writer is active',async function() {
        const work = harness();
        const held = await work.store.claimTarget(targetId);
        try {
            await work.assign(edge);
            assert.equal(work.binding.visibility(targetId).state,'read-only');
            assert.equal(work.binding.writerFor(targetId),null);
            assert.ok(Number.isFinite(work.runtime.status().tasks[0].lastRead));
            assert.equal(work.log.includes('start:command'),false);
            assert.equal(work.log.includes('start:legacy'),false);
        } finally {
            await work.stop();
            await work.store.release(held);
        }
    });

    it('commits markup only through the active target writer and a current edge markup fence',async function() {
        const work = harness();
        try {
            await work.assign(edge);
            const {binding,store} = work;
            const {segmentIds:[segmentId]} = await binding.commit({targetId,commandId:'open',expectedRevision:0,
                segments:[{start:1000,end:3000,state:'off'}]});
            const change = {targetId,commandId:'reason',expectedRevision:1,
                markup:[{segmentId,expectedSegmentRevision:1,start:1000,end:2000,value:'maintenance'}]};
            await assert.rejects(binding.commit(change),{code:'MARKUP_LEADER_REQUIRED'});
            const markup = await store.claimMarkup();
            await store.release(markup);
            await assert.rejects(binding.commit(change,{markup}),{code:'CONFLICT'});
            assert.equal((await binding.commit(change,{markup:await store.claimMarkup()})).position,2);
        } finally { await work.stop(); }
    });
});
