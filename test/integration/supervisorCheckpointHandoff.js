import assert from 'node:assert/strict';
import { execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createConnection, createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { setTimeout as pause } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import amqp from 'amqplib';
import { controlClient } from '../../src/application/control/index.js';
import { etcdSegmentStore, segmentAuthority } from '../../src/application/segmentState/index.js';
import { checkpointAddresses } from '../../src/infrastructure/persistence/etcd/processingOwner.js';

const machine = 'fixture-furnace';
const input = `scada.classify.${machine}`;
const output = 'scada.checkpoint-handoff.output';
const decisions = 'scada.checkpoint-handoff.decisions';
const route = 'fixture.power';
const start = 1720000000000;
const token = process.env.SCADA_EDGE_CHECKPOINT_TEST_TOKEN;
const target = process.env.SCADA_EDGE_CHECKPOINT_TEST_TARGET;
const addresses = new URL(process.env.SEGMENT_STATE_TEST_AMQP_URL);
const username = decodeURIComponent(addresses.username);
const password = decodeURIComponent(addresses.password);
const phaseTarget = 'fixture/native-phase';
const task = { machineId: machine, source: 'amqp-classify', runId: 'live' };
let infrastructure = {
    stompPort: process.env.SCADA_HISTORY_TEST_STOMP_PORT,
    managementPort: process.env.EDGE_CHECKPOINT_TEST_MANAGEMENT_PORT,
    stateUrl: process.env.ETCD_TEST_URL,
    controlUrl: process.env.EDGE_CHECKPOINT_CONTROL_TEST_URL
};
let stateClient = controlClient({ endpoints: [infrastructure.stateUrl] });
function stateCall(...args) { return stateClient(...args); }
const prefix = '/fixture/checkpoint/state';
const store = etcdSegmentStore(stateCall, { prefix, ttl: 120 });
const authority = segmentAuthority(store);
const checkpointPaths = checkpointAddresses(prefix, { targetId: target, task }, null, null, true);
const docker = promisify(execFile);

async function until(check, message, attempts = 100) {
    for (let attempt = 0; attempt < attempts; attempt += 1) {
        // eslint-disable-next-line no-await-in-loop
        const result = await check();
        if (result) { return result; }
        // eslint-disable-next-line no-await-in-loop
        await pause(200);
    }
    throw new Error(message);
}

async function appoint(gateway, generation) {
    const response = await fetch(`${gateway}/fixture/owner`, { method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' }, body: JSON.stringify({ generation }) });
    assert.equal(response.status, 204);
}

function classifierConfig() {
    return {
        mqtt: { host: '127.0.0.1', port: 1883, 'client-id': 'supervisor-checkpoint-handoff' },
        rabbitmq: { address: { host: '127.0.0.1', port: Number(infrastructure.stompPort) },
            vhost: '/', credentials: { login: username, passcode: password },
            destinations: { 'user-decisions': `/amq/queue/${decisions}` } },
        health: { port: 0 }, routing: { aliases: { [machine]: [{ topic: 'fixture/power', metric: 'power' }] } },
        machines: [{ id: machine, window: 15, segments: [
            { name: 'hot', condition: { above: { param: 'power', threshold: 10 } } },
            { name: 'idle', condition: { below: { param: 'power', threshold: 10 } } }
        ] }]
    };
}

async function gatewayAddress(child) {
    const lines = createInterface({ input: child.stdout });
    try {
        const [address] = await once(lines, 'line', { signal: AbortSignal.timeout(10000) });
        return new URL(address).origin;
    } finally {
        lines.close();
    }
}

async function fixturePort(container, port) {
    const { stdout } = await docker('docker', ['port', container, `${port}/tcp`]);
    return new URL(`http://${stdout.trim()}`).port;
}

async function startWorker(config, generation, gateway, outputQueue = output, { jar = process.argv[2], extras = {} } = {}) {
    const legacy = generation === 3;
    const checkpoint = legacy ? 'SCADA_BROKER_CHECKPOINT_' : 'SCADA_STREAM_PROCESSOR_CHECKPOINT_';
    const destination = legacy ? 'SUPERVISOR_SEGMENT_COMMAND_DESTINATION' : 'SCADA_STREAM_PROCESSOR_COMMAND_DESTINATION';
    const env = { ...process.env, CLASSIFY_GROUP: machine,
        [destination]: `/amq/queue/${outputQueue}`,
        [`${checkpoint}URL`]: gateway, [`${checkpoint}TOKEN`]: token,
        [`${checkpoint}TARGET`]: target, [`${checkpoint}GENERATION`]: String(generation), ...extras };
    delete env.SUPERVISOR_LEASE_URL;
    delete env.SUPERVISOR_LEASE_URL_HELD;
    const child = spawn('java', ['-Xmx384m', '-XX:ActiveProcessorCount=2', '-jar', resolve(jar), config],
        { env, stdio: ['ignore', 'inherit', 'inherit'] });
    await once(child, 'spawn');
    return child;
}

async function stopProcess(child, signal) {
    if (child?.exitCode === null && child.signalCode === null) {
        const done = once(child, 'exit');
        child.kill(signal);
        await done;
    }
}

async function send(channel, id, time, value, queue = input) {
    channel.sendToQueue(queue, Buffer.from(JSON.stringify({ eventId: id, ts: time, value })),
        { persistent: true, messageId: id, headers: { 'scada-route': route } });
    await channel.waitForConfirms();
}

async function collect(channel, match, outputQueue = output) {
    const observed = [];
    try {
        return await until(async () => {
            const message = await channel.get(outputQueue);
            if (!message) { return null; }
            channel.ack(message);
            const row = JSON.parse(message.content.toString());
            observed.push({ type: row.type, name: row.name, start: row.start, end: row.end,
                generation: row.processorOutput?.generation, pieces: row.pieces?.length });
            return match(row) ? row : null;
        }, 'Supervisor emitted no matching checkpoint handoff phase');
    } catch (error) {
        throw new Error(`Supervisor output observed while waiting: ${JSON.stringify(observed)}`, { cause: error });
    }
}

async function inputQueueStats() {
    const url = `http://127.0.0.1:${infrastructure.managementPort}/api/queues/%2F/${input}`;
    const auth = Buffer.from(`${username}:${password}`).toString('base64');
    const response = await fetch(url, { headers: { Authorization: `Basic ${auth}` }, signal: AbortSignal.timeout(2000) });
    assert.ok(response.ok);
    return await response.json();
}

async function acknowledged(count) {
    const queue = await inputQueueStats();
    return queue.messages_ready === 0 && queue.messages_unacknowledged === 0 && queue.message_stats?.ack >= count;
}

async function restartInfrastructure() {
    const { EDGE_CHECKPOINT_TEST_RABBIT_CONTAINER: rabbit, EDGE_CHECKPOINT_TEST_STATE_CONTAINER: state,
        EDGE_CHECKPOINT_TEST_CONTROL_CONTAINER: control } = process.env;
    const containers = [rabbit, state, control];
    assert.ok(containers.every(value => { return /^[a-f0-9]{64}$/u.test(value); }));
    await docker('docker', ['kill', ...containers]);
    const { stdout } = await docker('docker', ['inspect', '--format', '{{.State.Running}}', ...containers]);
    assert.deepEqual(stdout.trim().split('\n'), ['false', 'false', 'false']);
    await docker('docker', ['start', ...containers]);
    const [amqpPort, stompPort, managementPort, statePort, controlPort] = await Promise.all([
        fixturePort(rabbit, 5672), fixturePort(rabbit, 61613), fixturePort(rabbit, 15672),
        fixturePort(state, 2379), fixturePort(control, 2379)
    ]);
    addresses.port = amqpPort;
    infrastructure = { stompPort, managementPort, stateUrl: `http://127.0.0.1:${statePort}`, controlUrl: `http://127.0.0.1:${controlPort}` };
    stateClient = controlClient({ endpoints: [infrastructure.stateUrl] });
    await until(async () => {
        const checks = await Promise.allSettled([
            fetch(`${infrastructure.stateUrl}/health`, { signal: AbortSignal.timeout(1000) }),
            fetch(`${infrastructure.controlUrl}/health`, { signal: AbortSignal.timeout(1000) }),
            inputQueueStats()
        ]);
        return checks.every(check => { return check.status === 'fulfilled' && check.value.ok !== false; });
    }, 'Persistent infrastructure did not restart', 300);
    return await until(async () => {
        return amqp.connect(addresses.href, { timeout: 1000 }).catch(() => { return null; });
    }, 'RabbitMQ did not accept AMQP after restarting', 300);
}

async function checkpointRecord(path, call = stateCall) {
    const { kvs } = await call('/v3/kv/range', { key: Buffer.from(path).toString('base64') });
    return kvs?.[0] ? JSON.parse(Buffer.from(kvs[0].value, 'base64').toString()) : null;
}

async function workerOwner() {
    return await checkpointRecord(checkpointPaths.owner);
}

async function assertFenced(gateway, { generation, sessionId }) {
    const { revision, checkpoint } = await checkpointRecord(checkpointPaths.checkpoint);
    const response = await fetch(`${gateway}/v1/edge-checkpoint/commit`, { method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ targetId: target, task, generation, sessionId, expectedRevision: revision,
            checkpoint: { ...checkpoint, revision: revision + 1 } }) });
    assert.equal(response.status, 409);
    assert.equal((await response.json()).error.code, 'STALE_OWNERSHIP');
}

async function publishedEvidence(row, root = '/fixture/checkpoint') {
    const { outputId, generation } = row.processorOutput;
    const key = Buffer.from(`${root}/outputs/${outputId}`).toString('base64');
    const { kvs: [record] } = await stateCall('/v3/kv/range', { key });
    const evidence = JSON.parse(Buffer.from(record.value, 'base64').toString());
    assert.equal(evidence.generation, generation);
    return evidence;
}

async function applyPublished(row, writer, position, segmentId) {
    const evidence = await publishedEvidence(row);
    const segment = { start: row.start, end: row.duration === 0 ? null : row.end, state: row.name,
        ...(segmentId && { segmentId, expectedRevision: 1 }) };
    const command = { targetId: phaseTarget, commandId: `processor:${row.processorOutput.outputId}`, expectedRevision: position,
        sourceRevisions: [evidence.producerRevision], segments: [segment] };
    const receipt = await authority.commit(command, { writer });
    assert.deepEqual(await authority.commit(command, { writer }), receipt);
    return receipt.segmentIds[0];
}

async function holdAcks(port) {
    const sockets = new Set();
    const acknowledgements = [];
    const server = createServer(client => {
        const upstream = createConnection({ host: '127.0.0.1', port: Number(port) });
        sockets.add(client);
        sockets.add(upstream);
        client.on('close', () => { sockets.delete(client); upstream.destroy(); });
        upstream.on('close', () => { sockets.delete(upstream); client.destroy(); });
        client.on('error', () => { upstream.destroy(); });
        upstream.on('error', () => { client.destroy(); });
        upstream.pipe(client);
        let buffered = Buffer.alloc(0);
        let protocol = false;
        client.on('data', bytes => {
            buffered = Buffer.concat([buffered, bytes]);
            if (!protocol) {
                if (buffered.length < 8) { return; }
                upstream.write(buffered.subarray(0, 8));
                buffered = buffered.subarray(8);
                protocol = true;
            }
            while (buffered.length >= 8) {
                const size = buffered.readUInt32BE(3);
                const length = size + 8;
                if (buffered.length < length) { break; }
                const frame = buffered.subarray(0, length);
                buffered = buffered.subarray(length);
                const basicAck = frame[0] === 1 && size >= 4
                    && frame.readUInt16BE(7) === 60 && frame.readUInt16BE(9) === 80;
                if (basicAck) { acknowledgements.push(frame); }
                else { upstream.write(frame); }
            }
        });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    return { port: server.address().port, acknowledgements,
        async close() {
            for (const socket of sockets) { socket.destroy(); }
            await new Promise(done => { server.close(done); });
        } };
}

async function assignedHandoff(configFile, gateway, firstBroker) {
    const secondContainer = process.env.EDGE_CHECKPOINT_TEST_SECOND_BROKER;
    assert.match(secondContainer ?? '', /^[a-f0-9]{64}$/u);
    const [amqpPort, secondManagement] = await Promise.all([
        fixturePort(secondContainer, 5672), fixturePort(secondContainer, 15672)
    ]);
    const queueA = 'scada.checkpoint-direct.site-a';
    const queueB = 'scada.checkpoint-direct.site-b';
    const secondUrl = new URL(addresses.href);
    secondUrl.port = amqpPort;
    const remote = await amqp.connect(secondUrl.href);
    const [one, two] = await Promise.all([firstBroker.createConfirmChannel(), remote.createConfirmChannel()]);
    const [proxyA, proxyB] = await Promise.all([holdAcks(addresses.port), holdAcks(amqpPort)]);
    let initial;
    let successor;
    async function configure(portA, portB, adjacent = false) {
        const config = classifierConfig();
        if (adjacent) { config.machines[0]['close-transition-at-next-observation'] = true; }
        config['classifier-inputs'] = [[portA, queueA], [portB, queueB]].map(([port, queue]) => {
            return { machine, address: { host: '127.0.0.1', port: Number(port) }, vhost: '/', queue, tls: false,
                credentials: { login: username, passcode: password } };
        });
        await writeFile(configFile, JSON.stringify(config), { mode: 0o600 });
    }
    const aId = 'collector-a-before-ack';
    const bId = 'collector-b-before-ack';
    async function stats(port, queue) {
        const auth = Buffer.from(`${username}:${password}`).toString('base64');
        const result = await fetch(`http://127.0.0.1:${port}/api/queues/%2F/${queue}`, {
            headers: { Authorization: `Basic ${auth}` }, signal: AbortSignal.timeout(2000)
        });
        assert.ok(result.ok);
        return result.json();
    }
    async function snapshot() {
        return Promise.all([stats(infrastructure.managementPort, queueA), stats(secondManagement, queueB)]);
    }
    try {
        await Promise.all([one.assertQueue(queueA, { durable: true }), two.assertQueue(queueB, { durable: true })]);
        await configure(proxyA.port, proxyB.port);
        await appoint(gateway, 5);
        initial = await startWorker(configFile, 5, gateway);
        await until(async () => { return (await snapshot()).every(row => { return row.consumers === 1; }); },
            'The first direct owner did not subscribe to both collector brokers');
        for (const [channel, queue, eventId] of [[one, queueA, aId], [two, queueB, bId]]) {
            channel.sendToQueue(queue, Buffer.from(JSON.stringify({ ts: start + 6000, value: 42 })),
                { persistent: true, messageId: eventId, headers: { 'scada-route': route } });
        }
        await Promise.all([one.waitForConfirms(), two.waitForConfirms()]);
        await until(() => { return proxyA.acknowledgements.length === 1 && proxyB.acknowledgements.length === 1; },
            'The classifier did not reach ACK for both assigned inputs');
        const committed = await checkpointRecord(checkpointPaths.checkpoint);
        assert.ok([aId, bId].every(id => { return committed.checkpoint.state.recentEvents.includes(id); }));
        await until(async () => { return (await snapshot()).every(row => { return row.messages_unacknowledged === 1; }); },
            'Both source brokers must report the original delivery unacknowledged before the worker is killed');
        await stopProcess(initial, 'SIGKILL');
        await until(async () => { return (await snapshot()).every(row => { return row.messages_ready === 1 && row.consumers === 0; }); },
            'An unacknowledged observation failed to return to its original broker');
        assert.deepEqual(await checkpointRecord(checkpointPaths.checkpoint), committed);
        await configure(addresses.port, amqpPort);
        await appoint(gateway, 6);
        successor = await startWorker(configFile, 6, gateway);
        await until(async () => { return (await snapshot()).every(row => {
            return row.messages_ready === 0 && row.messages_unacknowledged === 0 && row.message_stats?.ack >= 1;
        }); },
        'The new owner failed to ACK replay from both of the same durable queues');
        const afterReplay = await checkpointRecord(checkpointPaths.checkpoint);
        for (const id of [aId, bId]) {
            assert.equal(afterReplay.checkpoint.state.recentEvents.filter(event => { return event === id; }).length, 1);
        }
        process.stdout.write('Direct worker handoff recovered both original broker queues after losing ACKs for a durable checkpoint\n');
    } finally {
        await Promise.allSettled([stopProcess(initial, 'SIGKILL'), stopProcess(successor, 'SIGKILL')]);
        await Promise.allSettled([proxyA.close(), proxyB.close(), one.close(), two.close()]);
        await remote.close();
    }
}

const scratch = await mkdtemp(join(tmpdir(), 'supervisor-handoff-'));
let broker = await amqp.connect(addresses.href);
let channel = await broker.createConfirmChannel();
let first;
let second;
let restarted;
let gatewayProcess;
let writer;
let markup;
const gatewayScript = fileURLToPath(new URL('./edgeCheckpointServer.js', import.meta.url));
function spawnGateway(scenario = 'queue', stateUrl = infrastructure.stateUrl) {
    const env = { ...process.env, ETCD_TEST_URL: stateUrl, EDGE_CHECKPOINT_CONTROL_TEST_URL: infrastructure.controlUrl, EDGE_CHECKPOINT_TEST_SCENARIO: scenario };
    return spawn(process.execPath, [gatewayScript], { env, stdio: ['ignore', 'pipe', 'inherit'] });
}

async function withCompactQuorum(run) {
    const network = `compact-jvm-quorum-${process.pid}`;
    const names = [0, 1, 2].map(index => { return `${network}-${index}`; });
    const members = names.map(name => { return `${name}=http://${name}:2380`; }).join(',');
    const image = process.env.SCADA_TEST_ETCD_IMAGE ?? 'gcr.io/etcd-development/etcd:v3.5.17';
    await docker('docker', ['network', 'create', network]);
    try {
        const starts = await Promise.allSettled(names.map(name => {
            return docker('docker', ['run', '-d', '--name', name, '--network', network, '--memory', '256m',
                '-p', '127.0.0.1::2379', '--entrypoint', '/usr/local/bin/etcd', image, '--name', name,
                '--listen-client-urls', 'http://0.0.0.0:2379', '--advertise-client-urls', `http://${name}:2379`,
                '--listen-peer-urls', 'http://0.0.0.0:2380', '--initial-advertise-peer-urls', `http://${name}:2380`,
                '--initial-cluster', members]);
        }));
        const failed = starts.find(result => { return result.status === 'rejected'; });
        if (failed) { throw failed.reason; }
        const endpoints = await Promise.all(names.slice(0, 2).map(async name => {
            return `http://127.0.0.1:${await fixturePort(name, 2379)}`;
        }));
        const call = controlClient({ endpoints, timeoutMs: 1000 });
        async function available() {
            try {
                await call('/v3/kv/range', { key: Buffer.from('/fixture/jvm-compact/ready').toString('base64') });
                return true;
            } catch { return false; }
        }
        await until(available, 'Three-member fixture did not establish a quorum');
        await docker('docker', ['stop', '-t', '1', names[2]]);
        await until(available, 'Two-member majority did not establish a quorum');
        const statuses = await Promise.all(endpoints.map(endpoint => {
            return controlClient({ endpoints: [endpoint], timeoutMs: 1000 })('/v3/maintenance/status', {});
        }));
        assert.equal(statuses[0].header.cluster_id, statuses[1].header.cluster_id);
        assert.equal(statuses[0].leader, statuses[1].leader);
        await run({ stateUrl: endpoints[0], call });
        process.stdout.write('Compact JVM fixture used a three-member etcd cluster with exactly two running members under 256 MiB limits\n');
    } finally {
        await Promise.allSettled(names.map(name => { return docker('docker', ['rm', '-f', name]); }));
        await docker('docker', ['network', 'rm', network]);
    }
}
async function assignedStreamHandoff(configFile, firstBroker, quorum) {
    const compact = Boolean(quorum);
    const catalogCall = quorum?.call ?? stateCall;
    const secondContainer = process.env.EDGE_CHECKPOINT_TEST_SECOND_BROKER;
    const secondPort = await fixturePort(secondContainer, 5672);
    const secondUrl = new URL(addresses.href);
    secondUrl.port = secondPort;
    const remote = await amqp.connect(secondUrl.href);
    const [home, alternate] = await Promise.all([firstBroker.createConfirmChannel(), remote.createConfirmChannel()]);
    const [proxyA, proxyB] = await Promise.all([holdAcks(addresses.port), holdAcks(secondPort)]);
    const root = compact ? '/fixture/jvm-compact' : '/fixture/jvm-stream';
    const offsetPaths = checkpointAddresses(`${root}/state`, { targetId: target, task }, null, null, true);
    const streamStore = etcdSegmentStore(catalogCall, { prefix: `${root}/state`, ttl: 120 });
    const canonical = segmentAuthority(streamStore);
    const phase = compact ? 'fixture/compact-phase' : 'fixture/stream-phase';
    const queuePrefix = compact ? 'fixture.jvm.compact' : 'fixture.jvm.stream';
    const outputQueue = `${queuePrefix}.timeline`;
    const decisionQueue = `${queuePrefix}.decisions`;
    const queueA = `${queuePrefix}.telemetry-a.v1`;
    const queueB = `${queuePrefix}.telemetry-b.v1`;
    const kiosk = `${queuePrefix}.kiosk.v1`;
    const telemetryExchange = `${queuePrefix}.raw-points`;
    const decisionsExchange = `${queuePrefix}.raw-decisions`;
    async function publishRaw(publisher, exchange, routingKey, body) {
        publisher.publish(exchange, routingKey, Buffer.from(JSON.stringify(body)), { persistent: true });
        await publisher.waitForConfirms();
    }
    const journalId = (kind, id) => {
        return `v1:${createHash('sha256').update(JSON.stringify([kind, id])).digest('hex')}`;
    };
    async function append(brokerInput, queue, { kind, id, body, originalRoute }) {
        const eventId = journalId(kind, id);
        brokerInput.sendToQueue(queue, Buffer.from(JSON.stringify(body)), { persistent: true, messageId: eventId,
            headers: { 'x-journal-event-id': eventId, 'x-journal-routing-key': originalRoute } });
        await brokerInput.waitForConfirms();
    }
    async function appendPoint(brokerInput, queue, id, ts, value) {
        await append(brokerInput, queue, { kind: 'telemetry', id, body: { eventId: id, ts, value }, originalRoute: route });
    }
    const streamGateway = spawnGateway(compact ? 'compact' : 'stream', quorum?.stateUrl);
    const jar = process.env.SCADA_TEST_SUPERVISOR_JAR ?? process.argv[2];
    let originalWorker;
    let nextWorker;
    async function configure(portA, portB, closeAtNextObservation = false) {
        const config = classifierConfig();
        config.machines[0]['close-transition-at-next-observation'] = closeAtNextObservation;
        config['classifier-inputs'] = [[portA, queueA, 'a'], [portB, queueB, 'b'], [portA, kiosk, 'kiosk']].map(([port, queue, sourceId]) => {
            const stream = { 'source-id': sourceId, incarnation: `${sourceId}-v1`,
                ...(compact && { 'binding-input': true }),
                ...(sourceId === 'kiosk' && { 'decision-destination': `/amq/queue/${decisionQueue}` }) };
            return { machine, address: { host: '127.0.0.1', port: Number(port) }, vhost: '/', queue, tls: false,
                credentials: { login: username, passcode: password }, stream };
        });
        await writeFile(configFile, JSON.stringify(config), { mode: 0o600 });
    }
    const segmentWriter = compact ? null : await streamStore.claimTarget(phase);
    const editor = compact ? null : await streamStore.claimMarkup();
    async function apply(row, revision, segmentId) {
        const evidence = await publishedEvidence(row, root);
        const segment = { start: row.start, end: row.duration === 0 ? null : row.end, state: row.name,
            ...(segmentId && { segmentId, expectedRevision: 1 }) };
        const proposal = { targetId: phase, commandId: `stream:${row.processorOutput.outputId}`, expectedRevision: revision,
            sourceRevisions: [evidence.producerRevision], segments: [segment] };
        const applied = await canonical.commit(proposal, { writer: segmentWriter });
        return applied.segmentIds[0];
    }
    try {
        const stream = { durable: true, arguments: { 'x-queue-type': 'stream', 'x-initial-cluster-size': 1 } };
        await Promise.all([home.assertQueue(queueA, stream), alternate.assertQueue(queueB, stream), home.assertQueue(kiosk, stream),
            home.assertQueue(outputQueue, { durable: true }), home.assertQueue(decisionQueue, { durable: true })]);
        const gateway = await gatewayAddress(streamGateway);
        await configure(proxyA.port, proxyB.port);
        await appoint(gateway, 7);
        if (compact) {
            await home.assertExchange(decisionsExchange, 'topic', { durable: true });
            await home.bindQueue(kiosk, decisionsExchange, '#');
            await Promise.all([[home, queueA], [alternate, queueB]].map(async ([publisher, queue]) => {
                await publisher.assertExchange(telemetryExchange, 'topic', { durable: true });
                await publisher.bindQueue(queue, telemetryExchange, route);
            }));
            const options = { SCADA_STREAM_PROCESSOR_COMPACT_TARGET: phase, SCADA_STREAM_PROCESSOR_SNAPSHOT_INTERVAL_MS: '3500' };
            const north = (id, seconds, value) => { return appendPoint(home, queueA, id, start + seconds * 1000, value); };
            const south = (id, seconds, value) => { return appendPoint(alternate, queueB, id, start + seconds * 1000, value); };
            originalWorker = await startWorker(configFile, 7, gateway, outputQueue, { jar, extras: options });
            await north('compact-open', 0, 42);
            await south('compact-overlap', 1, 43);
            await north('compact-north-frontier', 2, 44);
            await south('compact-south-frontier', 3, 43);
            const savedOpen = await until(async () => {
                const head = await canonical.readTarget(phase);
                return head.revision === 1 ? head : null;
            }, 'The real JVM did not commit a compact open phase');
            const [opened] = (await canonical.readChange(phase, 1)).segments;
            assert.equal(opened.start, start);
            assert.equal(opened.end, null);
            assert.equal(savedOpen.checkpoint.kind, 'rabbitmq-stream-recovery-v1');
            assert.equal(savedOpen.checkpoint.sources.length, 3);
            assert.ok(Buffer.byteLength(JSON.stringify(savedOpen.checkpoint)) < 4096);
            assert.deepEqual((await checkpointRecord(offsetPaths.checkpoint, catalogCall)).checkpoint,
                { revision: 0, kind: 'stream-recovery-lease' });
            await until(() => { return proxyA.acknowledgements.length >= 1 && proxyB.acknowledgements.length >= 1; },
                'Compact JVM did not reach ACK on both brokers after snapshot');
            const expired = await checkpointRecord(offsetPaths.owner, catalogCall);
            const decision = { event_id: 'compact-kiosk-decision', machine, start: start / 1000, tags: ['inspection'],
                user: 'fixture-operator', decided_at: start / 1000 + 1, properties: { source: 'kiosk' },
                splits: [{ start: start / 1000, end: start / 1000 + 0.5, tag: 'inspection' },
                    { start: start / 1000 + 0.5, end: start / 1000 + 1, tag: 'maintenance' }] };
            await stopProcess(originalWorker, 'SIGKILL');
            assert.equal((await canonical.readTarget(phase)).revision, 1);
            await configure(addresses.port, secondPort, true);
            await appoint(gateway, 8);
            nextWorker = await startWorker(configFile, 8, gateway, outputQueue, { jar, extras: options });
            const stale = await fetch(`${gateway}/v1/stream-recovery/commit`, { method: 'POST',
                headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                body: JSON.stringify({ identity: { targetId: target, task, generation: 7, sessionId: expired.sessionId },
                    command: { targetId: phase, commandId: 'stale-after-handoff', expectedRevision: 1, checkpoint: savedOpen.checkpoint } }) });
            assert.equal(stale.status, 409);
            const migrated = await until(async () => {
                const head = await canonical.readTarget(phase);
                return head.revision === 2 ? head : null;
            }, 'The cold JVM did not verify and migrate the saved phase rules');
            assert.notEqual(migrated.checkpoint.rulesVersion, savedOpen.checkpoint.rulesVersion);
            assert.deepEqual(migrated.checkpoint.sources, savedOpen.checkpoint.sources);
            assert.equal(migrated.checkpoint.watermark, savedOpen.checkpoint.watermark);
            assert.equal((await canonical.readSegment(phase, opened.segmentId)).end, null);
            assert.deepEqual((await canonical.readChange(phase, 2)).segments, []);
            await publishRaw(home, decisionsExchange, '', { ...decision, event_id: 'other-kiosk', machine: 'different-machine' });
            await publishRaw(home, decisionsExchange, '', decision);
            const crossing = { eventId: 'compact-close', ts: start + 4000, value: 0 };
            await publishRaw(home, telemetryExchange, route, crossing);
            await north('compact-close', 4, 0);
            await publishRaw(alternate, telemetryExchange, route, { ts: start + 5000, value: 0 });
            await publishRaw(home, telemetryExchange, route, { ts: start + 6000, value: 0 });
            const received = await collect(home, row => { return row.event_id === decision.event_id; }, decisionQueue);
            assert.deepEqual(received, decision);
            const after = await until(async () => {
                const head = await canonical.readTarget(phase);
                return head.revision >= 3 && head.checkpoint?.sources.find(row => { return row.sourceId === 'kiosk'; }).nextOffset === '2' ? head : null;
            }, 'The cold JVM did not advance compact recovery');
            const phases = (await canonical.readChange(phase, after.revision)).segments;
            assert.equal(phases[0].segmentId, opened.segmentId);
            assert.equal(phases[0].start, start);
            assert.equal(phases[0].end, start + 4000);
            assert.equal(after.checkpoint.sources.find(row => { return row.sourceId === 'kiosk'; }).nextOffset, '2');
            assert.equal((await home.checkQueue(decisionQueue)).messageCount, 0);
            const annotation = { targetId: phase, commandId: received.event_id, expectedRevision: after.revision,
                markup: received.splits.map(piece => { return { segmentId: opened.segmentId, expectedSegmentRevision: phases[0].revision,
                    start: piece.start * 1000, end: piece.end * 1000, value: piece.tag, data: received.properties }; }) };
            const applyMarkup = async () => {
                const response = await fetch(`${gateway}/fixture/markup`, { method: 'POST',
                    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
                    body: JSON.stringify(annotation) });
                assert.equal(response.status, 200);
                return response.json();
            };
            const receipt = await applyMarkup();
            assert.deepEqual(await applyMarkup(), receipt);
            const notes = (await canonical.readChange(phase, receipt.position)).markup;
            assert.deepEqual(notes.map(piece => { return [piece.segmentId, piece.start, piece.end, piece.value, piece.data]; }), [
                [opened.segmentId, start, start + 500, 'inspection', decision.properties],
                [opened.segmentId, start + 500, start + 1000, 'maintenance', decision.properties]
            ]);
            assert.deepEqual((await checkpointRecord(offsetPaths.checkpoint, catalogCall)).checkpoint,
                { revision: 0, kind: 'stream-recovery-lease' });
            assert.equal((await home.checkQueue(outputQueue)).messageCount, 0);
            await north('compact-short-on', 8, 42);
            await south('compact-short-off', 9, 0);
            await north('compact-isolated-on', 12, 42);
            await south('compact-isolated-on', 12, 42);
            await south('compact-after-gap', 50, 0);
            await north('compact-continued-a', 51, 0);
            await south('compact-continued-b', 52, 0);
            await north('compact-continued-frontier', 53, 0);
            const isolated = await until(async () => {
                const head = await canonical.readTarget(phase);
                return head.checkpoint?.watermark >= start + 51000 ? head : null;
            }, 'The compact worker did not pass the isolated observation');
            const readObservations = async () => {
                const snapshot = await streamStore.readSnapshot(phase, { limit: 32 });
                return snapshot.segments.filter(row => { return row.data?.phaseObservation === true; });
            };
            const observations = await readObservations();
            assert.deepEqual(observations.map(row => { return [row.start, row.end, row.state]; }),
                [[start + 12000, null, 'hot']]);
            const { segments: recovered } = await streamStore.readSnapshot(phase, { limit: 32 });
            assert.ok(recovered.some(row => { return row.start === start + 8000 && row.end === start + 9000 && row.state === 'hot'; }));
            await stopProcess(nextWorker, 'SIGKILL');
            await appoint(gateway, 9);
            nextWorker = await startWorker(configFile, 9, gateway, outputQueue, { jar, extras: options });
            await south('compact-restart-frontier-b', 54, 0);
            await north('compact-restart-frontier-a', 55, 0);
            await south('compact-restart-advanced', 56, 0);
            await until(async () => {
                const head = await canonical.readTarget(phase);
                return head.revision > isolated.revision && head.checkpoint.generation === 9 && head.checkpoint.watermark >= start + 54000;
            }, 'The cold JVM did not resume after an isolated point');
            assert.deepEqual(await readObservations(), observations);
            process.stdout.write('Real JVM rebuilt compact recovery after SIGKILL and closed the original phase UUID without full checkpoints\n');
            return;
        }
        originalWorker = await startWorker(configFile, 7, gateway, outputQueue, { jar });
        await appendPoint(home, queueA, 'stream-open', start, 42);
        const opened = await collect(home, row => { return row.name === 'hot' && row.duration === 0; }, outputQueue);
        assert.equal(opened.start, start);
        assert.equal(opened.processorOutput.generation, 7);
        const segmentId = await apply(opened, 0);
        const decision = { event_id: 'stream-kiosk-decision', machine, start: start / 1000, tags: ['inspection'],
            user: 'fixture-operator', decided_at: start / 1000 + 1, properties: { source: 'kiosk' } };
        await append(home, kiosk, { kind: 'kiosk', id: decision.event_id, body: decision, originalRoute: 'icht2' });
        await appendPoint(alternate, queueB, 'stream-continue-b', start + 2000, 43);
        const received = await collect(home, row => { return row.event_id === decision.event_id; }, decisionQueue);
        assert.deepEqual(received, decision);
        const annotation = { targetId: phase, commandId: received.event_id, expectedRevision: 1,
            markup: [{ segmentId, expectedSegmentRevision: 1, start: start + 500, end: start + 1500,
                value: received.tags[0], data: received.properties }] };
        const note = await canonical.commit(annotation, { writer: segmentWriter, markup: editor });
        await until(() => { return proxyA.acknowledgements.length >= 2 && proxyB.acknowledgements.length >= 1; },
            'The JVM did not reach ACK for the three Stream inputs');
        const before = await checkpointRecord(offsetPaths.checkpoint);
        assert.deepEqual(before.checkpoint.state.streamAnchors, {
            a: { incarnation: 'a-v1', offset: '0', eventId: journalId('telemetry', 'stream-open') },
            b: { incarnation: 'b-v1', offset: '0', eventId: journalId('telemetry', 'stream-continue-b') },
            kiosk: { incarnation: 'kiosk-v1', offset: '0', eventId: journalId('kiosk', decision.event_id) }
        });
        await stopProcess(originalWorker, 'SIGKILL');
        await configure(addresses.port, secondPort);
        await appoint(gateway, 8);
        nextWorker = await startWorker(configFile, 8, gateway, outputQueue, { jar });

        await appendPoint(alternate, queueB, 'stream-resumed', start + 3000, 44);
        await until(async () => {
            return (await checkpointRecord(offsetPaths.checkpoint)).checkpoint.state.streamAnchors.b.offset === '1';
        }, 'The cold JVM did not continue from the saved telemetry position');
        await appendPoint(home, queueA, 'stream-closing', start + 4000, 0);
        const closed = await collect(home, row => { return row.name === 'hot' && row.duration > 0; }, outputQueue);
        assert.equal(closed.start, start);
        assert.ok(closed.end >= start + 3000 && closed.end <= start + 4000);
        assert.equal(closed.processorOutput.generation, 8);
        assert.equal(await apply(closed, 2, segmentId), segmentId);
        assert.deepEqual((await canonical.readReceipt(phase, decision.event_id)).result, note);
        assert.equal((await canonical.readChange(phase, 2)).markup[0].value, 'inspection');
        assert.equal((await home.checkQueue(decisionQueue)).messageCount, 0);
        const after = await checkpointRecord(offsetPaths.checkpoint);
        assert.equal(after.checkpoint.state.streamAnchors.a.offset, '1');
        assert.deepEqual(after.checkpoint.state.streamAnchors.kiosk, before.checkpoint.state.streamAnchors.kiosk);
        process.stdout.write('Real JVM Supervisor resumed three RabbitMQ Streams from durable anchors after SIGKILL, kept the open phase UUID and preserved the original kiosk markup\n');
    } finally {
        await Promise.allSettled([stopProcess(originalWorker, 'SIGKILL'), stopProcess(nextWorker, 'SIGKILL'),
            stopProcess(streamGateway, 'SIGKILL'), proxyA.close(), proxyB.close()]);
        await Promise.allSettled([segmentWriter && streamStore.release(segmentWriter), editor && streamStore.release(editor), remote.close(), home.close()]);
    }
}


try {
    await Promise.all([input, output, decisions].map(queue => {
        return channel.assertQueue(queue, { durable: true, ...(queue === input && { arguments: { 'x-single-active-consumer': true } }) });
    }));
    const config = join(scratch, 'application.json');
    await writeFile(config, JSON.stringify(classifierConfig()), { mode: 0o600 });
    gatewayProcess = spawnGateway();
    const gateway = await gatewayAddress(gatewayProcess);
    await appoint(gateway, 3);
    first = await startWorker(config, 3, gateway);
    await until(async () => { return (await channel.checkQueue(input)).consumerCount === 1; }, 'Initial worker did not subscribe');
    await send(channel, 'opening', start, 42);
    const opened = await collect(channel, row => { return row.name === 'hot' && row.duration === 0; });
    assert.equal(opened.start, start);
    assert.equal(opened.processorOutput.generation, 3);
    writer = await store.claimTarget(phaseTarget);
    const segmentId = await applyPublished(opened, writer, 0);
    markup = await store.claimMarkup();
    const annotation = { targetId: phaseTarget, commandId: 'operator-reason', expectedRevision: 1,
        markup: [{ segmentId, expectedSegmentRevision: 1, start: start + 500, end: start + 1500, value: 'inspection' }] };
    const annotationReceipt = await authority.commit(annotation, { writer, markup });
    const annotated = (await authority.readChange(phaseTarget, 2)).markup;
    assert.equal(annotated[0].annotationId, annotationReceipt.annotationIds[0]);
    await store.release(markup);
    markup = null;
    await send(channel, 'still-open', start + 2000, 43);
    await until(() => { return acknowledged(2); }, 'The first Supervisor did not ACK the open phase observations');
    await stopProcess(first, 'SIGKILL');
    await until(async () => { return (await channel.checkQueue(input)).consumerCount === 0; }, 'Stopped worker is still subscribed');
    await appoint(gateway, 4);
    second = await startWorker(config, 4, gateway);
    await until(async () => { return (await channel.checkQueue(input)).consumerCount === 1; }, 'Successor did not subscribe');
    await send(channel, 'opening', start, 42);
    await send(channel, 'continued', start + 3000, 44);
    await until(() => { return acknowledged(4); }, 'The successor did not ACK the replay and continuation');
    const continued = await collect(channel, row => {
        return row.name === 'hot' && row.duration === 0 && row.processorOutput?.generation === 4;
    });
    assert.equal(continued.start, start);
    const owner = await workerOwner();
    assert.equal(owner.generation, 4);
    const durable = await checkpointRecord(checkpointPaths.checkpoint);
    const pendingOutputCount = (await channel.checkQueue(output)).messageCount;
    await Promise.all([second, gatewayProcess].map(child => { return stopProcess(child, 'SIGKILL'); }));
    await assert.rejects(() => { return fetch(`${gateway}/fixture/owner`); }, TypeError);
    await until(async () => { return (await channel.checkQueue(input)).consumerCount === 0; }, 'Failed worker is still subscribed');
    await send(channel, 'closing', start + 4000, 0);
    await send(channel, 'idle', start + 5000, 0);
    await until(async () => { return !(await workerOwner()); }, 'Failed worker lease did not expire', 225);
    const waiting = await inputQueueStats();
    assert.equal(waiting.consumers, 0);
    assert.equal(waiting.messages_ready, 2);
    assert.equal(waiting.messages_unacknowledged, 0);
    assert.equal(waiting.message_stats.ack, 4);
    assert.equal((await channel.checkQueue(output)).messageCount, pendingOutputCount);
    assert.equal((await authority.readTarget(phaseTarget)).revision, 2);
    assert.deepEqual(await checkpointRecord(checkpointPaths.checkpoint), durable);
    await broker.close();
    broker = null;
    broker = await restartInfrastructure();
    channel = await broker.createConfirmChannel();
    const restoredQueue = await channel.checkQueue(input);
    assert.equal(restoredQueue.messageCount, 2);
    assert.equal(restoredQueue.consumerCount, 0);
    assert.equal((await channel.checkQueue(output)).messageCount, pendingOutputCount);
    assert.deepEqual(await checkpointRecord(checkpointPaths.checkpoint), durable);
    assert.equal((await authority.readTarget(phaseTarget)).revision, 2);
    assert.deepEqual((await authority.readChange(phaseTarget, 2)).markup, annotated);
    writer = await store.renewTarget(phaseTarget, writer) ?? await store.claimTarget(phaseTarget);
    assert.ok(writer, 'The original canonical writer must be recoverable');
    await writeFile(config, JSON.stringify(classifierConfig()), { mode: 0o600 });
    gatewayProcess = spawnGateway();
    const recoveredGateway = await gatewayAddress(gatewayProcess);
    restarted = await startWorker(config, 4, recoveredGateway);
    await until(() => { return acknowledged(2); }, 'The restarted owner did not ACK the queued transition to idle');
    await assertFenced(recoveredGateway, owner);
    const closed = await collect(channel, row => { return row.name === 'hot' && row.duration > 0; });
    assert.equal(closed.start, start);
    assert.ok(closed.end >= start + 3000 && closed.end <= start + 4000, 'closure falls between the last hot and first idle sample');
    assert.equal(closed.processorOutput.generation, 4);
    assert.equal(await applyPublished(closed, writer, 2, segmentId), segmentId);
    const idle = await collect(channel, row => { return row.name === 'idle' && row.duration === 0; });
    assert.equal(idle.start, start + 4000);
    assert.deepEqual((await publishedEvidence(idle)).predecessor, { state: 'hot', start, end: closed.end });
    const idleId = await applyPublished(idle, writer, 3);
    assert.notEqual(idleId, segmentId);
    assert.equal((await authority.readTarget(phaseTarget)).revision, 4);
    assert.equal((await authority.readSegment(phaseTarget, segmentId)).start, start);
    assert.deepEqual((await authority.readReceipt(phaseTarget, annotation.commandId)).result, annotationReceipt);
    // The following handoff cases have their own owners and may outlive this lease.
    await store.release(writer);
    writer = null;
    process.stdout.write('Pinned worker recovered an acknowledged phase and RabbitMQ backlog after a hard restart of the edge services\n');
    await stopProcess(restarted, 'SIGKILL');
    await until(async () => { return !(await workerOwner()); }, 'Prior worker lease did not expire', 225);
    await assignedHandoff(config, recoveredGateway, broker);
    await assignedStreamHandoff(config, broker);
    await withCompactQuorum(quorum => { return assignedStreamHandoff(config, broker, quorum); });
} finally {
    await Promise.all([first, second, restarted, gatewayProcess].map(child => { return stopProcess(child, 'SIGKILL'); }));
    if (writer) { await store.release(writer); }
    if (markup) { await store.release(markup); }
    await broker?.close();
    await rm(scratch, { recursive: true, force: true });
}
