import { z } from 'zod';
import { jsonDigest } from '../../infrastructure/replication/canonicalJSON.js';
import segmentCommand, { commandError } from './segmentCommand.js';
import { isAnchoredStreamRecovery, parseStreamRecovery, recovery, recoverySource } from './streamRecoveryCheckpoint.js';

const overlap = z.strictObject({
    previous: recoverySource,
    candidate: recoverySource,
    count: z.number().int().nonnegative(),
    digest: z.string().regex(/^[a-f0-9]{64}$/u)
});
const certificate = z.strictObject({
    targetId: z.string().min(1).max(240),
    revision: z.number().int().positive(),
    checkpoint: recovery,
    epoch: z.number().int().positive(),
    sources: z.array(overlap).min(1).max(16)
});

function requireCoverage(condition) {
    if (!condition) { throw commandError('INVALID_STREAM_REMAP', 'Stream overlap does not preserve the recovery frontier'); }
}

// Stream offsets may be sparse. Only the independent journal verifier can
// attest to all intermediate records. Here we check both ends and bounds.
function covers({ replayOffset, nextOffset }, count) {
    const span = BigInt(nextOffset) - BigInt(replayOffset);
    if (span === 0n) { return count === (nextOffset === '0' ? 0 : 1); }
    return span === 1n ? count === 1 : count >= 2 && BigInt(count) <= span;
}

function replacement(source, proof) {
    requireCoverage(proof && jsonDigest(source) === jsonDigest(proof.previous));
    const { candidate, count } = proof;
    requireCoverage(source.sourceId === candidate.sourceId && source.incarnation !== candidate.incarnation &&
        source.lastAppliedEventId === candidate.lastAppliedEventId &&
        (source.replayOffset === source.nextOffset) === (candidate.replayOffset === candidate.nextOffset) &&
        covers(source, count) && covers(candidate, count));
    if (source.replayOffset !== source.nextOffset) {
        requireCoverage(candidate.replayEventId && (!source.replayEventId || candidate.replayEventId === source.replayEventId));
    }
    return candidate;
}

function verified(value) {
    const parsed = certificate.parse(value);
    const { checkpoint, sources } = parsed;
    parseStreamRecovery(checkpoint);
    requireCoverage(!checkpoint.rollback && isAnchoredStreamRecovery(checkpoint) && sources.length === checkpoint.sources.length);
    const byId = new Map(sources.map(row => { return [row.previous.sourceId, row]; }));
    const mapped = checkpoint.sources.map(row => { return replacement(row, byId.get(row.sourceId)); });
    const next = parseStreamRecovery({ ...checkpoint, generation: checkpoint.generation + 1, sources: mapped });
    requireCoverage(isAnchoredStreamRecovery(next));
    return { parsed, next, digest: jsonDigest(parsed) };
}

export function streamRemapDigest(value) { return verified(value).digest; }

export function approvedRemap(value, owner, approvedDigest) {
    const { parsed, next, digest } = verified(value);
    if (owner?.epoch !== parsed.epoch || digest !== approvedDigest) {
        throw commandError('UNAPPROVED_STREAM_REMAP', 'Expected independent approval for this lease epoch and exact overlap');
    }
    const { targetId, revision, checkpoint } = parsed;
    const command = segmentCommand({ targetId, commandId: `stream-remap:${digest}`, expectedRevision: revision, checkpoint: next });
    return { command, previous: checkpoint };
}

// This path cannot create geometry, retire a segment, modify markup or
// choose a new seed. The signed proposal still needs the live owner's
// confirmed prefix, including the compare against this exact base revision.
export function prepareRemap(replica, command, previous) {
    const { targetId, commandId, expectedRevision: base, checkpoint } = command;
    const head = replica.readTarget(targetId);
    if (head.revision !== base || jsonDigest(head.checkpoint) !== jsonDigest(previous)) {
        throw commandError('STALE_TARGET', 'Stream remap checkpoint changed');
    }
    const position = base + 1;
    return {
        command, base, fields: [],
        head: { revision: position, checkpoint },
        event: { position, targetId, commandId, segments: [], markup: [] },
        receipt: { fingerprint: jsonDigest(command), result: { position, segmentIds: [], annotationIds: [] } }
    };
}
