import { randomUUID } from 'node:crypto';
import { processingError } from '../../../application/streamProcessing/processingError.js';
import { assertSeparateEtcd } from './separateEtcd.js';
import { parseProcessingCheckpoint, processingCheckpointActions } from '../../../application/streamProcessing/checkpointIdentity.js';
import { assignmentGeneration, assignmentValue, checkpointAddresses, ownerMatches, producerKey } from './processingOwner.js';
import { jsonDigest } from '../../replication/canonicalJSON.js';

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

function stale() { return processingError('STALE_OWNERSHIP', 'Worker checkpoint ownership is no longer current'); }
function conflict() { return processingError('CHECKPOINT_CONFLICT', 'Worker checkpoint revision conflicts with durable state'); }
async function view(call, keys, withProducer = false) {
    const addressesToRead = [keys.owner, keys.generation, keys.checkpoint, ...(withProducer && keys.producer ? [keys.producer] : []), ...(keys.evidence ? [keys.evidence, keys.evidenceStart] : [])];
    const result = await call('/v3/kv/txn', { compare: [], success: addressesToRead.map(range), failure: [] });
    if (result.succeeded !== true || result.responses?.length !== addressesToRead.length
        || result.responses.some(row => { return !row.response_range; })) { throw new Error('Invalid etcd worker checkpoint view'); }
    const [owner, generation, checkpoint, producer, proof, evidenceStart] = result.responses.map(row => { return row.response_range.kvs?.[0]; });
    return { owner, generation, checkpoint, producer, proof, evidenceStart };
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

function initialCheckpoint(keys, checkpoint) {
    return keys.evidenceStart
        ? [[keys.checkpoint, { revision: 0, checkpoint }], [keys.evidenceStart, null]]
        : [[keys.checkpoint, { revision: 0, checkpoint }]];
}

function nextClaim(keys, rows, identity) {
    const previous = decode(rows.generation);
    const prior = assignmentGeneration(keys, previous, identity.generation);
    const current = decode(rows.owner);
    if (identity.generation < prior || (current?.generation === identity.generation && !ownerMatches(keys, current, identity))) { throw stale(); }
    const compare = [version(keys.owner, rows.owner), version(keys.generation, rows.generation)];
    const success = identity.generation > prior ? [put(keys.generation, assignmentValue(keys, identity.generation))] : [];
    if (keys.producer && identity.generation > prior) {
        compare.push(version(keys.producer, rows.producer));
        success.push(witnessAdvance(keys, rows, prior, identity.generation));
    }
    if (!rows.checkpoint) {
        for (const [key, value] of initialCheckpoint(keys, identity.checkpoint)) {
            compare.push(version(key));
            success.push(put(key, value));
        }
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

function active(keys, rows, identity) {
    const owner = decode(rows.owner);
    if (!ownerMatches(keys, owner, identity)) { throw stale(); }
    return owner;
}

async function load(call, keys, identity) {
    const rows = await view(call, keys);
    active(keys, rows, identity);
    return decode(rows.checkpoint);
}

async function claim(call, ttl, keys, identity) {
    const rows = await view(call, keys, true);
    const grant = nextClaim(keys, rows, identity);
    const owner = ownerMatches(keys, grant.current, identity) ? grant.current
        : { generation: identity.generation, sessionId: identity.sessionId, epoch: randomUUID(), ...(!keys.legacy && { taskKey: keys.taskKey }) };
    if (!await leaseWrite(call, ttl, keys, { ...grant, owner })) { throw stale(); }
    return await load(call, keys, identity);
}

async function renew(call, ttl, keys, identity) {
    const rows = await view(call, keys);
    const owner = active(keys, rows, identity);
    if (!await leaseWrite(call, ttl, keys, { compare: [version(keys.owner, rows.owner)], success: [], owner })) { throw stale(); }
    return { renewed: true };
}

async function release(call, keys, identity) {
    const rows = await view(call, keys);
    if (!ownerMatches(keys, decode(rows.owner), identity)) { return { released: false }; }
    const remove = { request_delete_range: { key: encode(keys.owner) } };
    return { released: await compareWrite(call, [sameValue(keys.owner, rows.owner)], [remove]) };
}

function alreadyCommitted(record, checkpoint) {
    return record.revision === checkpoint.revision && jsonDigest(record.checkpoint) === jsonDigest(checkpoint);
}

async function verifyCommitRace(call, keys, identity, owner, receipt) {
    const next = await view(call, keys);
    if (active(keys, next, identity).epoch !== owner.epoch) { throw stale(); }
    if (alreadyCommitted(decode(next.checkpoint), identity.checkpoint)) { return receipt; }
    throw conflict();
}

async function commit(call, keys, identity) {
    const { expectedRevision, checkpoint } = identity;
    const rows = await view(call, keys);
    const owner = active(keys, rows, identity);
    const record = decode(rows.checkpoint);
    const receipt = { committed: true, revision: checkpoint.revision };
    if (alreadyCommitted(record, checkpoint)) { return receipt; }
    if (record.revision !== expectedRevision) { throw conflict(); }
    const compare = [sameValue(keys.owner, rows.owner), version(keys.checkpoint, rows.checkpoint)];
    if (await compareWrite(call, compare, [put(keys.checkpoint, { revision: checkpoint.revision, checkpoint })])) { return receipt; }
    return await verifyCommitRace(call, keys, identity, owner, receipt);
}

function writeProof(call, keys, rows, identity, { proof, first }) {
    const compare = [sameValue(keys.owner, rows.owner), version(keys.checkpoint, rows.checkpoint),
        version(keys.producer, rows.producer), version(keys.evidence, rows.proof)];
    const writes = [put(keys.evidence, proof)];
    if (first) {
        compare.push(version(keys.evidenceStart, rows.evidenceStart));
        writes.push(put(keys.evidenceStart, identity.outputId));
    }
    return compareWrite(call, compare, writes);
}

async function certify(call, keys, identity, buildEvidence) {
    if (!keys.evidence) { throw processingError('BAD_REQUEST', 'No processing evidence scope is configured'); }
    const rows = await view(call, keys, true);
    const owner = active(keys, rows, identity);
    const first = Boolean(rows.evidenceStart) && decode(rows.evidenceStart) === null;
    const proof = buildEvidence({ identity, witness: decode(rows.producer), stored: decode(rows.checkpoint)?.checkpoint,
        prior: decode(rows.proof), producerTargetId: keys.producerTargetId,
        first: rows.evidenceStart ? first : undefined });
    if (await writeProof(call, keys, rows, identity, { proof, first })) { return { certified: true }; }
    const next = await view(call, keys, true);
    if (active(keys, next, identity).epoch !== owner.epoch || next.producer?.mod_revision !== rows.producer.mod_revision) { throw stale(); }
    if (jsonDigest(decode(next.proof)) !== jsonDigest(proof)) { throw conflict(); }
    return { certified: true };
}

export default function processingCheckpointStore(call, { assigned, prefix = '/scada/processing-state', ttl = 30, producer, evidence, legacyTaskOwnership = false } = {}) {
    if (typeof call !== 'function' || typeof assigned !== 'function' || typeof prefix !== 'string'
        || !prefix.startsWith('/') || prefix.endsWith('/') || !Number.isSafeInteger(ttl) || ttl < 1) {
        throw new TypeError('Invalid edge worker checkpoint store options');
    }
    producerKey(prefix, producer);
    const evidenceRoot = evidence?.path(producer);
    const actions = evidence ? [...processingCheckpointActions, 'evidence'] : processingCheckpointActions;
    const writers = { claim, renew };
    const readers = { load, commit, release, evidence: certify };
    const store = Object.fromEntries(actions.map(action => {
        return [action, async input => {
            const identity = parseProcessingCheckpoint(action, input, evidence?.parse);
            const keys = checkpointAddresses(prefix, identity, producer, evidenceRoot, legacyTaskOwnership);
            if (Object.hasOwn(writers, action)) {
                if (await assigned(identity) !== true) { throw stale(); }
                return await writers[action](call, ttl, keys, identity);
            }
            return await readers[action](call, keys, identity, evidence?.build);
        }];
    }));
    return Object.assign(store, {
        async activeFence(input) {
            const identity = parseProcessingCheckpoint('load', input);
            const keys = checkpointAddresses(prefix, identity, producer, evidenceRoot, legacyTaskOwnership);
            if (await assigned(identity) !== true) { throw stale(); }
            const rows = await view(call, keys);
            active(keys, rows, identity);
            // Renewal preserves the owner value. Release, expiry and a successor all invalidate the compare.
            return { key: keys.owner, value: rows.owner.value };
        }
    });
}

export async function openProcessingCheckpoint({
    controlCall, stateCall, controlKey = '/scada/control/catalog', prefix = '/scada/processing-state', ...options
}) {
    const store = processingCheckpointStore(stateCall, { ...options, prefix });
    await assertSeparateEtcd(controlCall, stateCall, controlKey, `${prefix}/identity`);
    return store;
}
