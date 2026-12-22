import { createServer } from 'node:http';
import { once } from 'node:events';
import { readBody } from '@yarkivaev/simple-server';
import { controlClient } from '../../src/application/control/index.js';
import { openEdgeWorkerCheckpoint } from '../../src/infrastructure/persistence/etcd/workerCheckpoint.js';
import workerCheckpointRoutes from '../../src/infrastructure/http/edge/workerCheckpointRoutes.js';
import { compactStreamSnapshotRoutes, compactStreamSnapshots, etcdSegmentStore, segmentAuthority } from '../../src/application/segmentState/index.js';

const token = process.env.SCADA_EDGE_CHECKPOINT_TEST_TOKEN;
const targetId = process.env.SCADA_EDGE_CHECKPOINT_TEST_TARGET;
const controlCall = controlClient({ endpoints: [process.env.EDGE_CHECKPOINT_CONTROL_TEST_URL] });
const stateCall = controlClient({ endpoints: [process.env.ETCD_TEST_URL] });
const scenario = process.env.EDGE_CHECKPOINT_TEST_SCENARIO;
const roots = new Map([['compact', '/fixture/jvm-compact'], ['stream', '/fixture/jvm-stream']]);
const root = roots.get(scenario) ?? '/fixture/checkpoint';
const assignmentKey = Buffer.from(`${root}/assignment`).toString('base64');
const workerTask = { machineId: 'fixture-furnace', source: 'amqp-classify', runId: 'live' };

const store = await openEdgeWorkerCheckpoint({ controlCall, stateCall, controlKey: `${root}/control`,
    prefix: `${root}/state`, producer: { targetId, task: workerTask, producerTargetId: 'fixture/producer',
        evidencePrefix: `${root}/outputs` },
    async assigned(identity) {
        const { kvs } = await controlCall('/v3/kv/range', { key: assignmentKey });
        const owner = kvs?.[0] ? JSON.parse(Buffer.from(kvs[0].value, 'base64').toString()) : null;
        return owner?.generation === identity.generation && identity.targetId === targetId
            && Object.entries(workerTask).every(([key, value]) => { return identity.task[key] === value; });
    } });
const routes = workerCheckpointRoutes({ store, targetIds: [targetId], token });
let commitMarkup;

if (scenario === 'compact') {
    const target = 'fixture/compact-phase';
    const segments = etcdSegmentStore(stateCall, { prefix: `${root}/state`, ttl: 120 });
    const authority = segmentAuthority(segments);
    const writer = await segments.claimTarget(target);
    const markup = await segments.claimMarkup();
    commitMarkup = command => { return authority.commit({ ...command, targetId: target }, { writer, markup }); };
    const recovery = compactStreamSnapshots({ targetId: target, workerTargetId: targetId, workers: store,
        async snapshot() {
            const head = await authority.readTarget(target);
            if (!head.revision) { return { ...head, latest: null }; }
            const snapshot = await segments.readSnapshot(target, { limit: 32 });
            if (snapshot.position !== head.revision) { throw Object.assign(new Error('Read raced with a commit'), { code: 'CONFLICT' }); }
            const latest = snapshot.segments.filter(row => { return !row.retired && row.data?.phaseObservation !== true; })
                .sort((a, b) => { return b.start - a.start; })[0];
            return { ...head, latest };
        },
        commit(command, tokens) { return authority.commit(command, { ...tokens, writer }); }
    });
    routes.push(...compactStreamSnapshotRoutes({ store: recovery, token }));
}

async function assign(request, response) {
    if (request.headers.authorization !== `Bearer ${token}`) { return response.writeHead(403).end(); }
    const { generation } = JSON.parse(await readBody(request));
    if (!Number.isSafeInteger(generation) || generation < 1) { return response.writeHead(400).end(); }
    await controlCall('/v3/kv/put', { key: assignmentKey,
        value: Buffer.from(JSON.stringify({ generation })).toString('base64') });
    return response.writeHead(204).end();
}

const server = createServer((request, response) => {
    if (request.method === 'POST' && request.url === '/fixture/owner') {
        return assign(request, response).catch(error => { response.destroy(error); });
    }
    if (commitMarkup && request.method === 'POST' && request.url === '/fixture/markup') {
        if (request.headers.authorization !== `Bearer ${token}`) { return response.writeHead(403).end(); }
        return readBody(request).then(JSON.parse).then(commitMarkup).then(result => {
            return response.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify(result));
        }).catch(error => { return response.writeHead(409).end(error.code ?? error.name); });
    }
    const match = routes.find(route => { return route.matches(request); });
    if (match) { return match.handle(request, response).catch(error => { response.destroy(error); }); }
    return response.writeHead(404).end();
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
process.stdout.write(`http://127.0.0.1:${server.address().port}\n`);
