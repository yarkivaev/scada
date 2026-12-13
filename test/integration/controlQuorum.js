import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { setTimeout as pause } from 'node:timers/promises';
import { controlClient, controlStore } from '../../src/application/control/index.js';
import { etcdSegmentStore, segmentAuthority } from '../../src/application/segmentState/index.js';
function docker(...args) { return execFileSync('docker', args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim(); }
const network = `control-quorum-${process.pid}`;
const names = [0, 1, 2].map((index) => { return `${network}-${index}`; });
const cluster = names.map((name) => { return `${name}=http://${name}:2380`; }).join(',');
const image = process.env.SCADA_TEST_ETCD_IMAGE || 'gcr.io/etcd-development/etcd:v3.5.17';
const started = [];
async function waitForMajority(read, message) {
    const deadline = Date.now() + 30000;
    let cause;
    do {
        // eslint-disable-next-line no-await-in-loop
        try { return await read(); } catch (error) { cause = error; }
        // eslint-disable-next-line no-await-in-loop
        await pause(300);
    } while (Date.now() < deadline);
    throw new Error(message, { cause });
}
let stage = 'starting three members';
try {
    docker('network', 'create', network);
    for (const name of names) {
        docker('run', '-d', '--name', name, '--network', network, '-p', '127.0.0.1::2379', '--entrypoint', '/usr/local/bin/etcd',
            image, '--name', name, '--listen-client-urls', 'http://0.0.0.0:2379', '--advertise-client-urls', `http://${name}:2379`,
            '--listen-peer-urls', 'http://0.0.0.0:2380', '--initial-advertise-peer-urls', `http://${name}:2380`, '--initial-cluster', cluster);
        started.push(name);
    }
    const endpoints = names.map((name) => { return `http://${docker('port', name, '2379/tcp')}`; });
    const call = controlClient({ endpoints, timeoutMs: 1000 });
    const store = controlStore(call, '/quorum-test');
    const segmentStore = etcdSegmentStore(call, { prefix: '/segment-quorum-test', ttl: 120 });
    const authority = segmentAuthority(segmentStore);
    const targetId = 'kiln/phase';
    const catalog = { version: '1', nodes: [], tasks: [] };
    await waitForMajority(() => { return store.read(); }, 'three-member quorum did not become readable');
    await store.publish(catalog);
    stage = 'acquiring initial segment and markup leases';
    const writer = await segmentStore.claimTarget(targetId);
    const markup = await segmentStore.claimMarkup();
    const creation = { targetId, commandId: 'open', expectedRevision: 0, segments: [{ start: 1000, end: null, state: 'off' }] };
    const receipt = await authority.commit(creation, { writer });
    const [segmentId] = receipt.segmentIds;
    stage = 'transferring the writer after stopping one member';
    docker('stop', '-t', '1', names[0]);
    await waitForMajority(() => { return store.read(); }, 'remaining majority did not elect a leader');
    await store.publish({ ...catalog, version: '2' });
    await segmentStore.release(writer);
    const successor = await segmentStore.claimTarget(targetId);
    assert.deepEqual(await authority.commit(creation, { writer: successor }), receipt);
    const correction = { targetId, commandId: 'closed', expectedRevision: 1,
        segments: [{ segmentId, expectedRevision: 1, start: 500, end: 2500, state: 'off' }] };
    await assert.rejects(authority.commit(correction, { writer }), { code: 'CONFLICT' });
    await authority.commit(correction, { writer: successor });
    const note = { targetId, commandId: 'reason', expectedRevision: 2,
        markup: [{ segmentId, expectedSegmentRevision: 2, start: 1000, end: 2000, value: 'maintenance' }] };
    stage = 'rejecting writes without a majority';
    docker('stop', '-t', '1', names[1]);
    await assert.rejects(store.publish({ ...catalog, version: '3' }));
    await assert.rejects(authority.commit(note, { writer: successor, markup }));
    stage = 'restoring a majority and checking unmodified state';
    docker('start', names[1]);
    await waitForMajority(() => { return store.read(); }, 'restarted member did not restore majority');
    await store.publish({ ...catalog, version: '4' });
    assert.equal((await store.read()).catalog.version, '4');
    assert.equal((await authority.readSegment(targetId, segmentId)).start, 500);
    assert.equal((await authority.readTarget(targetId)).revision, 2);
    const { annotationIds } = await authority.commit(note, { writer: successor, markup });
    assert.equal(annotationIds.length, 1);
    assert.equal((await authority.readChange(targetId, 3)).markup[0].segmentId, segmentId);
    process.stdout.write('three-member etcd: one failure tolerable, majority loss rejects writes, recovery succeeds\n');
} catch (error) {
    throw new Error(`Three-member etcd fixture failed while ${stage}`, { cause: error });
} finally {
    for (const name of started) { try { docker('rm', '-f', name); } catch {
        // Best-effort cleanup of local test containers.
    } }
    try { docker('network', 'rm', network); } catch {
        // Network may not have been created.
    }
}
