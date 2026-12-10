import { randomUUID } from 'node:crypto';
import { commandError } from '../../../application/segmentState/segmentCommand.js';
import openIsolatedSegmentState from '../../../application/segmentState/openIsolatedSegmentState.js';
import { jsonDigest } from '../../replication/canonicalJSON.js';
import { buildWorkerCheckpointEvidence, evidenceFields, evidencePath } from './workerCheckpointEvidence.js';

export const workerCheckpointLimit = 512 * 1024;

export const workerCheckpointActions = ['claim', 'load', 'commit', 'renew', 'release', 'evidence'];

function validId(value) { return typeof value === 'string' && value.trim().length > 0 && value.length <= 240; }
function encode(value) { return Buffer.from(value).toString('base64'); }
function decode(row) { return row ? JSON.parse(Buffer.from(row.value, 'base64').toString()) : null; }
function range(key) { return { request_range: { key: encode(key) } }; }
function put(key, value, lease) {
    return { request_put: { key: encode(key), value: encode(JSON.stringify(value)), ...(lease && { lease }) } };
}
function version(key, row) {
    return row ? { key: encode(key), target: 'MOD', result: 'EQUAL', mod_revision: row.mod_revision }
        : { key: encode(key), target: 'VERSION', result: 'EQUAL', version: '0' };
}
function sameValue(key, row) { return { key: encode(key), target: 'VALUE', result: 'EQUAL', value: row.value }; }

function validTask(task) { return [task?.machineId, task?.source, task?.runId].every(validId); }

function normalTask({ machineId, source, runId }) { return { machineId, source, runId }; }

function inputRevision(action, expectedRevision) {
    if (action === 'claim') { return 0; }
    if (action === 'commit' && Number.isSafeInteger(expectedRevision) && expectedRevision >= 0
        && expectedRevision < Number.MAX_SAFE_INTEGER) { return expectedRevision + 1; }
    throw commandError('BAD_REQUEST', 'Invalid expected worker checkpoint revision');
}

function checkCheckpoint(checkpoint, revision) {
    if (!checkpoint || checkpoint.revision !== revision || Array.isArray(checkpoint)) {
        throw commandError('BAD_REQUEST', 'Invalid worker checkpoint revision');
    }
    if (Buffer.byteLength(JSON.stringify(checkpoint)) > workerCheckpointLimit) {
        throw commandError('BODY_TOO_LARGE', 'Worker checkpoint exceeded its byte limit');
    }
}

export function parseWorkerCheckpoint(action, input) {
    const { targetId, task, generation, sessionId, expectedRevision, checkpoint } = input ?? {};
    if (!workerCheckpointActions.includes(action) || !validId(targetId) || !validTask(task) || !validId(sessionId)
        || !Number.isSafeInteger(generation) || generation < 1) {
        throw commandError('BAD_REQUEST', 'Invalid worker checkpoint identity');
    }
    if (action === 'claim' || action === 'commit') { checkCheckpoint(checkpoint, inputRevision(action, expectedRevision)); }
    return { targetId, task: normalTask(task), generation, sessionId, expectedRevision, checkpoint,
        ...(action === 'evidence' && evidenceFields(input)) };
}

function stale() { return commandError('STALE_OWNERSHIP', 'Worker checkpoint ownership is no longer current'); }
function conflict() { return commandError('CHECKPOINT_CONFLICT', 'Worker checkpoint revision conflicts with durable state'); }
function matches(owner, identity) {
    return owner?.generation === identity.generation && owner.sessionId === identity.sessionId;
}

function producerKey(prefix, producer) {
    if (!producer) { return null; }
    if (!validTask(producer.task) || !validId(producer.targetId) || !validId(producer.producerTargetId)
        || producer.targetId === producer.producerTargetId) { throw new TypeError('Invalid reserved producer checkpoint target'); }
    return `${prefix}/targets/${encodeURIComponent(producer.producerTargetId)}/head`;
}

function addresses(prefix, identity, producer) {
    const taskKey = jsonDigest(identity.task);
    if (producer && (identity.targetId !== producer.targetId || taskKey !== jsonDigest(normalTask(producer.task)))) { throw stale(); }
    const root = `${prefix}/worker-checkpoints/${encodeURIComponent(identity.targetId)}/${taskKey}`;
    return { owner: `${root}/owner`, generation: `${root}/generation`, checkpoint: `${root}/checkpoint`,
        producer: producerKey(prefix, producer), producerTargetId: producer?.producerTargetId,
        evidence: identity.outputId && producer && `${evidencePath(producer)}/${identity.outputId}` };
}

async function view(call, keys, withProducer = false) {
    const addressesToRead = [keys.owner, keys.generation, keys.checkpoint, ...(withProducer && keys.producer ? [keys.producer] : []), ...(keys.evidence ? [keys.evidence] : [])];
    const result = await call('/v3/kv/txn', { compare: [], success: addressesToRead.map(range), failure: [] });
    if (result.succeeded !== true || result.responses?.length !== addressesToRead.length
        || result.responses.some(row => { return !row.response_range; })) { throw new Error('Invalid etcd worker checkpoint view'); }
    const [owner, generation, checkpoint, producer, proof] = result.responses.map(row => { return row.response_range.kvs?.[0]; });
    return { owner, generation, checkpoint, producer, proof };
}

async function compareWrite(call, compare, success) {
    const result = await call('/v3/kv/txn', { compare, success, failure: [] });
    if (typeof result.succeeded !== 'boolean') { throw new Error('Invalid etcd worker checkpoint transaction'); }
    return result.succeeded;
}

function witnessAdvance(keys, rows, prior, generation) {
    const witness = decode(rows.producer);
    if ((witness?.revision ?? 0) !== prior || (witness?.checkpoint?.generation ?? 0) !== prior) {
        throw new Error('Reserved producer head does not match checkpoint assignment');
    }
    return put(keys.producer, { revision: generation, checkpoint: { generation } });
}

function nextClaim(keys, rows, identity) {
    const prior = decode(rows.generation) ?? 0;
    const current = decode(rows.owner);
    if (identity.generation < prior || (current?.generation === identity.generation && !matches(current, identity))) { throw stale(); }
    const compare = [version(keys.owner, rows.owner), version(keys.generation, rows.generation)];
    const success = identity.generation > prior ? [put(keys.generation, identity.generation)] : [];
    if (keys.producer && identity.generation > prior) {
        compare.push(version(keys.producer, rows.producer));
        success.push(witnessAdvance(keys, rows, prior, identity.generation));
    }
    if (!rows.checkpoint) {
        compare.push(version(keys.checkpoint, rows.checkpoint));
        success.push(put(keys.checkpoint, { revision: 0, checkpoint: identity.checkpoint }));
    }
    return { compare, success, current };
}

async function leaseWrite(call, ttl, keys, grant) {
    const { ID: lease } = await call('/v3/lease/grant', { TTL: String(ttl) });
    if (typeof lease !== 'string' || !/^[1-9][0-9]*$/u.test(lease)) { throw new Error('Invalid etcd lease result'); }
    if (await compareWrite(call, grant.compare, [...grant.success, put(keys.owner, grant.owner, lease)])) { return true; }
    const { kvs } = await call('/v3/kv/range', range(keys.owner).request_range);
    if (kvs?.[0]?.lease === lease && kvs[0].value === encode(JSON.stringify(grant.owner))) { return true; }
    await call('/v3/lease/revoke', { ID: lease });
    return false;
}

function active(rows, identity) {
    const owner = decode(rows.owner);
    if (!matches(owner, identity)) { throw stale(); }
    return owner;
}

async function load(call, keys, identity) {
    const rows = await view(call, keys);
    active(rows, identity);
    return decode(rows.checkpoint);
}

async function claim(call, ttl, keys, identity) {
    const rows = await view(call, keys, true);
    const grant = nextClaim(keys, rows, identity);
    const owner = matches(grant.current, identity) ? grant.current
        : { generation: identity.generation, sessionId: identity.sessionId, epoch: randomUUID() };
    if (!await leaseWrite(call, ttl, keys, { ...grant, owner })) { throw stale(); }
    return await load(call, keys, identity);
}

async function renew(call, ttl, keys, identity) {
    const rows = await view(call, keys);
    const owner = active(rows, identity);
    if (!await leaseWrite(call, ttl, keys, { compare: [version(keys.owner, rows.owner)], success: [], owner })) { throw stale(); }
    return { renewed: true };
}

async function release(call, keys, identity) {
    const rows = await view(call, keys);
    if (!matches(decode(rows.owner), identity)) { return { released: false }; }
    const remove = { request_delete_range: { key: encode(keys.owner) } };
    return { released: await compareWrite(call, [sameValue(keys.owner, rows.owner)], [remove]) };
}

function alreadyCommitted(record, checkpoint) {
    return record.revision === checkpoint.revision && jsonDigest(record.checkpoint) === jsonDigest(checkpoint);
}

async function verifyCommitRace(call, keys, identity, owner, receipt) {
    const next = await view(call, keys);
    if (active(next, identity).epoch !== owner.epoch) { throw stale(); }
    if (alreadyCommitted(decode(next.checkpoint), identity.checkpoint)) { return receipt; }
    throw conflict();
}

async function commit(call, keys, identity) {
    const { expectedRevision, checkpoint } = identity;
    const rows = await view(call, keys);
    const owner = active(rows, identity);
    const record = decode(rows.checkpoint);
    const receipt = { committed: true, revision: checkpoint.revision };
    if (alreadyCommitted(record, checkpoint)) { return receipt; }
    if (record.revision !== expectedRevision) { throw conflict(); }
    const compare = [sameValue(keys.owner, rows.owner), version(keys.checkpoint, rows.checkpoint)];
    if (await compareWrite(call, compare, [put(keys.checkpoint, { revision: checkpoint.revision, checkpoint })])) { return receipt; }
    return await verifyCommitRace(call, keys, identity, owner, receipt);
}

async function certify(call, keys, identity) {
    if (!keys.evidence) { throw commandError('BAD_REQUEST', 'No Supervisor evidence scope is configured'); }
    const rows = await view(call, keys, true);
    const owner = active(rows, identity);
    const proof = buildWorkerCheckpointEvidence({ identity, witness: decode(rows.producer), stored: decode(rows.checkpoint)?.checkpoint,
        prior: decode(rows.proof), producerTargetId: keys.producerTargetId });
    const compare = [sameValue(keys.owner, rows.owner), version(keys.checkpoint, rows.checkpoint),
        version(keys.producer, rows.producer), version(keys.evidence, rows.proof)];
    if (await compareWrite(call, compare, [put(keys.evidence, proof)])) { return { certified: true }; }
    const next = await view(call, keys, true);
    if (active(next, identity).epoch !== owner.epoch || next.producer?.mod_revision !== rows.producer.mod_revision) { throw stale(); }
    if (jsonDigest(decode(next.proof)) !== jsonDigest(proof)) { throw conflict(); }
    return { certified: true };
}

export default function workerCheckpointStore(call, { assigned, prefix = '/scada/segment-state', ttl = 30, producer } = {}) {
    if (typeof call !== 'function' || typeof assigned !== 'function' || typeof prefix !== 'string'
        || !prefix.startsWith('/') || prefix.endsWith('/') || !Number.isSafeInteger(ttl) || ttl < 1) {
        throw new TypeError('Invalid edge worker checkpoint store options');
    }
    producerKey(prefix, producer);
    evidencePath(producer);
    const writers = { claim, renew };
    const readers = { load, commit, release, evidence: certify };
    return Object.fromEntries(workerCheckpointActions.map(action => {
        return [action, async input => {
            const identity = parseWorkerCheckpoint(action, input);
            const keys = addresses(prefix, identity, producer);
            if (Object.hasOwn(writers, action)) {
                if (await assigned(identity) !== true) { throw stale(); }
                return await writers[action](call, ttl, keys, identity);
            }
            return await readers[action](call, keys, identity);
        }];
    }));
}

export async function openEdgeWorkerCheckpoint({ controlCall, stateCall, controlKey, ...options }) {
    await openIsolatedSegmentState({ controlCall, stateCall, controlKey, prefix: options.prefix });
    return workerCheckpointStore(stateCall, options);
}
