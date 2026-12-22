import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { setTimeout as pause } from 'node:timers/promises';
import amqplib from 'amqplib';
import pg from 'pg';
import { controlClient } from '../../src/application/control/index.js';
import {
    canonicalTimelineRead, canonicalTimelineWrite, etcdHistoricalJobs, etcdSegmentStore, exportSegmentSnapshot, lateObservationDispatch,
    lateObservationSource, recoverArchiveGap, segmentArchiveAmqp, segmentAuthority, segmentCommandArchive, segmentHistoricalRuntime, segmentJournalAmqp, segmentStateArchive
} from '../../src/application/segmentState/index.js';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { jsonDigest } from '../../src/infrastructure/replication/canonicalJSON.js';

const url = process.env.SEGMENT_STATE_TEST_AMQP_URL;
const root = `segments-${randomUUID()}`;
const targetId = 'kiln/phase';
const pool = new pg.Pool({ connectionTimeoutMillis: 5000 });
const call = controlClient({ endpoints: [process.env.ETCD_TEST_URL] });
const store = etcdSegmentStore(call, { prefix: `/${root}`, ttl: 120 });
const authority = segmentAuthority(store);
const archive = segmentStateArchive(pool);
const sender = segmentJournalAmqp({ url, exchange: root, routingKey: targetId, store });
const receiver = segmentArchiveAmqp({ url, queue: root, targetIds: [targetId], archive,
    quarantine(record) { assert.fail(`Unexpected archive rejection: ${record.code}`); } });
const broker = await amqplib.connect(url);

async function waitForPosition(position) {
    for (let attempt = 0; attempt < 50; attempt += 1) {
        // Broker confirmation and the archive commit are independent.
        // eslint-disable-next-line no-await-in-loop
        if (await archive.position(targetId) === position) { return; }
        // eslint-disable-next-line no-await-in-loop
        await pause(100);
    }
    assert.equal(await archive.position(targetId), position);
}

async function serve(routes) {
    const server = createServer((request, response) => {
        const match = routes.find(route => { return route.matches(request); });
        if (match) {
            return match.handle(request, response).catch(error => {
                response.destroy(error);
            });
        }
        response.writeHead(404).end();
        return undefined;
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { url: `http://127.0.0.1:${server.address().port}`, async close() { server.close(); await once(server, 'close'); } };
}

const edgeBase = { url: null };
const centralBase = { url: null, available: false };

function createHistoricalRuntimes({ edgeJobs, centralJobs, writer, segmentId }) {
    const edgeToken = 'fixture-edge';
    const centralToken = 'fixture-central';
    const targetRuntime = { visibility() { return { state: 'writable' }; }, commit(command) { return authority.commit(command, { writer }); } };
    const edge = segmentHistoricalRuntime({ role: 'edge', targetIds: [targetId], jobs: edgeJobs, token: edgeToken, targetRuntime,
        async coverage() { return []; }, central: { baseUrl: 'http://fixture.invalid', token: centralToken, fetch(address, options) {
            if (!centralBase.available) { return Promise.reject(new Error('Central connection unavailable')); }
            return fetch(new URL(new URL(address).pathname, centralBase.url), options);
        } } });
    const central = segmentHistoricalRuntime({ role: 'central', targetIds: [targetId], jobs: centralJobs, token: centralToken,
        edgeForTarget() { return { baseUrl: edgeBase.url, token: edgeToken }; },
        async readContext() { return { ...await archive.context(targetId, { from: 0, to: 3000 }), coverage: [{ start: 0, end: 3000 }] }; },
        async calculate(request, context) {
            const [segment] = context.segments;
            assert.equal(segment.segmentId, segmentId);
            return { segments: [{ segmentId, expectedRevision: segment.revision, start: request.input.payload.timeMs,
                end: segment.end, state: segment.state }] };
        } });
    return [edge, central];
}

async function historicalRoundTrip(writer, segmentId) {
    const taskId = root;
    const eventId = 'old-input';
    const reference = `late:${jsonDigest([taskId, eventId])}`;
    const edgeJobs = etcdHistoricalJobs(call, { prefix: `/${root}/history-edge` });
    const centralJobs = etcdHistoricalJobs(call, { prefix: `/${root}/history-central` });
    const [edge, central] = createHistoricalRuntimes({ edgeJobs, centralJobs, writer, segmentId });
    const [edgeHttp, centralHttp] = await Promise.all([serve(edge.extraRoutes()), serve(central.extraRoutes())]);
    edgeBase.url = edgeHttp.url;
    centralBase.url = centralHttp.url;
    const source = lateObservationSource(pool);
    try {
        await Promise.all([edge.start(), central.start()]);
        await pool.query(`INSERT INTO classifier_late_input(task_id,event_id,channel,time_ms,value) VALUES($1,$2,'input',400,0.3)`, [taskId, eventId]);
        const drain = lateObservationDispatch({ taskId, targetId, rulesVersion: 'fixture-v1', store, source, readTarget: authority.readTarget,
            route: edge.route, contextFor() { return { range: { start: 400, end: 2500 }, requiredContext: { start: 0, end: 3000 } }; } });
        assert.equal(await drain(), 1);
        await edge.drain();
        assert.equal((await edgeJobs.read(targetId, reference)).status, 'pending');
        assert.deepEqual(await source.pending(taskId, 8), []);
        centralBase.available = true;
        await edge.drain();
        await central.drain();
        assert.equal((await centralJobs.read(targetId, reference)).status, 'committed');
        assert.equal((await authority.readSegment(targetId, segmentId)).start, 400);
    } finally {
        await Promise.all([edge.stop(), central.stop()]);
        await Promise.all([edgeHttp.close(), centralHttp.close()]);
    }
}

async function snapshotAfterRetention(markup) {
    const snapshotTarget = 'kiln/snapshot';
    const writer = await store.claimTarget(snapshotTarget);
    const {publicKey,privateKey} = generateKeyPairSync('ed25519');
    const sourceId = 'isolated-edge-quorum';
    function apply(commandId,expectedRevision,changes) {
        return authority.commit({targetId:snapshotTarget,commandId,expectedRevision,...changes},{writer,markup});
    }
    try {
        const {segmentIds:[old]} = await apply('initial',0,{segments:[{start:1000,end:3000,state:'off'}]});
        await archive.receive(await store.readChange(snapshotTarget,1));
        const {annotationIds:[annotationId]} = await apply('reason',1,{markup:[{
            segmentId:old,expectedSegmentRevision:1,start:1200,end:2000,value:'maintenance'
        }]});
        await apply('remove-reason',2,{markup:[{
            annotationId,expectedRevision:1,segmentId:old,expectedSegmentRevision:1,start:1200,end:2000,value:null
        }]});
        const {segmentIds:[successor]} = await apply('replace',3,{retire:[{segmentId:old,expectedRevision:1}],
            segments:[{start:700,end:null,state:'off',predecessorIds:[old]}]});
        const snapshot = await exportSegmentSnapshot({store,sourceId,privateKey})(snapshotTarget);
        await apply('close',4,{segments:[{segmentId:successor,expectedRevision:1,start:700,end:3500,state:'off'}]});
        await archive.receive(await store.readChange(snapshotTarget,5));
        const delayed = await store.readChange(snapshotTarget,3);
        const journal = `/${root}/targets/${encodeURIComponent(snapshotTarget)}/journal/`;
        const deleted = [2,3,4].map(position => {
            return {request_delete_range:{key:Buffer.from(`${journal}${String(position).padStart(16,'0')}`).toString('base64')}};
        });
        await call('/v3/kv/txn',{compare:[],success:deleted,failure:[]});
        const recover = recoverArchiveGap({archive,readChange:store.readChange});
        assert.deepEqual(await recover(snapshotTarget,5),{status:'snapshot-required',position:1,missingPosition:2});
        const resume = recoverArchiveGap({archive,readChange:store.readChange,snapshot:{trust:{sourceId,publicKey},load() { return snapshot; }}});
        assert.deepEqual(await resume(snapshotTarget,5),{status:'caught-up',position:5});
        assert.deepEqual(await archive.receive(delayed),{position:5,duplicate:true});
        assert.equal((await archive.readSegment(snapshotTarget,old)).retired,true);
        assert.equal((await archive.readSegment(snapshotTarget,successor)).end,3500);
        const {rows} = await pool.query('SELECT document FROM segment_state_archive_markup WHERE target_id=$1',[snapshotTarget]);
        assert.equal(rows[0].document.annotationId,annotationId);
        assert.equal(rows[0].document.value,null);
    } finally { await store.release(writer); }
}

try {
    const channel = await broker.createChannel();
    await channel.assertExchange(root, 'direct', { durable: true });
    await channel.assertQueue(root, { durable: true });
    await channel.bindQueue(root, root, targetId);
    await channel.close();

    const writer = await store.claimTarget(targetId);
    const markup = await store.claimMarkup();
    const creation = { targetId, commandId: 'open', expectedRevision: 0,
        segments: [{ start: 1000, end: null, state: 'off' }] };
    const { segmentIds: [segmentId] } = await authority.commit(creation, { writer });
    await authority.commit({ targetId, commandId: 'reason', expectedRevision: 1,
        markup: [{ segmentId, expectedSegmentRevision: 1, start: 1050, end: 1100, value: 'maintenance' }] }, { writer, markup });
    await store.release(writer);
    const successor = await store.claimTarget(targetId);
    const correction = { targetId, commandId: 'closed', expectedRevision: 2,
        segments: [{ segmentId, expectedRevision: 1, start: 500, end: 2500, state: 'off' }] };
    await authority.commit(correction, { writer: successor });
    assert.equal((await authority.commit(correction, { writer: successor })).segmentIds[0], segmentId);

    const publisher = await broker.createConfirmChannel();
    const late = await authority.readChange(targetId, 3);
    publisher.publish(root, targetId, Buffer.from(JSON.stringify(late)), { persistent: true });
    await publisher.waitForConfirms();
    await publisher.close();

    await receiver.start();
    await sender.start();
    assert.equal(await sender.drain(targetId), 3);
    await waitForPosition(3);
    assert.equal((await archive.readSegment(targetId, segmentId)).start, 500);
    const { rows } = await pool.query('SELECT document FROM segment_state_archive_markup WHERE target_id=$1', [targetId]);
    assert.equal(rows.length, 1);
    assert.equal(rows[0].document.segmentId, segmentId);
    assert.equal(rows[0].document.value, 'maintenance');
    const edits = canonicalTimelineWrite({ targetId, archive, authority, store, commit(command) {
        return authority.commit(command, { writer: successor, markup });
    } });
    const timeline = canonicalTimelineRead({ targetId, archive });
    const selected = await timeline.rowById(segmentId);
    const edit = { segmentId, expectedRevision: selected.revision, targetRevision: selected.targetRevision,
        commandId: 'operator-edit', tags: ['inspection'], properties: { reason: 'maintenance report' } };
    const audit = { id: 51, displayName: 'Example operator', decidedAt: new Date(3000) };
    const receipt = await edits.update(edit, audit);
    assert.deepEqual(await edits.replay(edit, { ...audit, decidedAt: new Date(3500) }), receipt);
    assert.equal(await sender.drain(targetId), 4);
    await waitForPosition(4);
    const updated = await timeline.rowById(segmentId);
    assert.deepEqual(updated.tags, ['inspection']);
    assert.deepEqual(updated.properties, edit.properties);
    assert.equal(updated.start_time.getTime(), 500);
    assert.equal(updated.targetRevision, 4);
    await historicalRoundTrip(successor, segmentId);
    assert.equal(await sender.drain(targetId), 5);
    await waitForPosition(5);
    const revised = await timeline.rowById(segmentId);
    assert.equal(revised.start_time.getTime(), 400);
    assert.equal(revised.markup[0].value, 'inspection');
    await snapshotAfterRetention(markup);
    const cold = etcdSegmentStore(call, { prefix: `/${root}`, commandArchive: segmentCommandArchive(pool) });
    assert.ok(await cold.retireCommands(targetId, 'receipts', 1));
    const replay = await segmentAuthority(cold).commit(creation, { writer: successor });
    assert.equal(replay.segmentIds[0], segmentId);
    await assert.rejects(store.readReceipt(targetId, 'open'), /archive required/u);
    process.stdout.write('canonical segment creation, markup, failover, duplicate/out-of-order delivery and stable archive ID passed\n');
} finally {
    try { await Promise.all([sender.stop(), receiver.stop()]); }
    finally { await Promise.all([broker.close(), pool.end()]); }
}
