import { z } from 'zod';
import { parseStreamOffset } from '../streamProcessing/streamCursor.js';
import { jsonDigest } from '../../infrastructure/replication/canonicalJSON.js';

const kind = 'rabbitmq-stream-recovery-v1';
const id = z.string().min(1).max(240);
const offset = z.string().refine(value => {
    try { parseStreamOffset(value); return true; } catch { return false; }
});
export const recoverySource = z.strictObject({
    sourceId: id, incarnation: id, replayOffset: offset, nextOffset: offset, lastAppliedEventId: id.optional(),
    replayEventId: id.optional()
}).refine(row => {
    return (row.nextOffset !== '0' || row.lastAppliedEventId === undefined) &&
        (row.replayEventId === undefined || BigInt(row.replayOffset) < BigInt(row.nextOffset) &&
            (BigInt(row.replayOffset) !== BigInt(row.nextOffset) - 1n || row.replayEventId === row.lastAppliedEventId));
});
const phase = z.strictObject({ name: id, start: z.number().int(), end: z.number().int() })
    .refine(row => { return row.start <= row.end; });
const seed = z.strictObject({
    position: z.number().int(),
    parameters: z.record(id, z.tuple([z.number().int(), z.number()])).refine(values => { return Object.keys(values).length <= 64; }),
    phase: phase.optional()
}).refine(row => {
    return (row.phase === undefined || row.phase.end <= row.position) &&
        Object.values(row.parameters).every(([time]) => { return time <= row.position; });
});
const legacySource = z.strictObject({ sourceId: id, incarnation: id, nextOffset: offset, lastAppliedEventId: id.optional() })
    .refine(row => { return (row.nextOffset === '0') === (row.lastAppliedEventId === undefined); });
const rollback = z.strictObject({
    sourcePosition: z.number().int().positive(),
    observedThrough: z.number().int(),
    sources: z.array(legacySource).min(1).max(16)
});
export const recovery = z.strictObject({
    kind: z.literal(kind),
    generation: z.number().int().positive(),
    rulesVersion: id,
    warmupStart: z.number().int(),
    watermark: z.number().int(),
    sources: z.array(recoverySource).min(1).max(16),
    seed: seed.optional(),
    rollback: rollback.optional()
});

function isRecovery(checkpoint) { return checkpoint?.kind === kind; }

function validCoverage({ sources, warmupStart, watermark, seed: prefix }) {
    return warmupStart <= watermark && new Set(sources.map(row => { return row.sourceId; })).size === sources.length &&
        (prefix === undefined || prefix.position <= warmupStart) &&
        sources.every(row => { return BigInt(row.replayOffset) <= BigInt(row.nextOffset); });
}

/** Existing checkpoint formats stay valid. A Stream recovery must retain a replayable prefix. */
export function parseStreamRecovery(checkpoint) {
    if (!isRecovery(checkpoint)) { return checkpoint; }
    return recovery.refine(validCoverage, 'Invalid Stream replay coverage').parse(checkpoint);
}

export function isAnchoredStreamRecovery(checkpoint) {
    return isRecovery(checkpoint) && checkpoint.sources.every(row => {
        return (row.nextOffset === '0') === (row.lastAppliedEventId === undefined) &&
            (row.replayOffset === '0' || row.replayOffset === row.nextOffset || row.replayEventId !== undefined);
    });
}

function canAdvanceLegacy(previous, next) {
    const { rollback: before, ...frozen } = previous;
    const { rollback: after, ...snapshot } = next;
    if (!after || jsonDigest(frozen) !== jsonDigest(snapshot)
        || after.observedThrough < (before?.observedThrough ?? previous.watermark)
        || after.sourcePosition < (before?.sourcePosition ?? 0)) { return false; }
    const updated = new Map(after.sources.map(row => { return [row.sourceId, row]; }));
    return after.sources.length === previous.sources.length && (before?.sources ?? previous.sources).every(row => {
        const candidate = updated.get(row.sourceId);
        return candidate?.incarnation === row.incarnation && BigInt(candidate.nextOffset) >= BigInt(row.nextOffset)
            && (candidate.nextOffset !== row.nextOffset || candidate.lastAppliedEventId === row.lastAppliedEventId);
    });
}

export function canReplaceStreamRules(previous, next, expectedRules) {
    if (!isAnchoredStreamRecovery(previous) || !isAnchoredStreamRecovery(next) || previous.rollback || next.rollback ||
        previous.rulesVersion !== expectedRules || next.rulesVersion === expectedRules || next.generation <= previous.generation) {
        return false;
    }
    return jsonDigest({ ...previous, rulesVersion: next.rulesVersion, generation: next.generation }) === jsonDigest(next);
}

/** Changes to the input journals or rules require an explicit recovery procedure. */
export function canAdvanceStreamRecovery(previous, next) {
    if (next === undefined) { return true; }
    if (!isRecovery(previous)) { return !isRecovery(next) || next.rollback === undefined; }
    if (isRecovery(next) && (previous.rollback || next.rollback)) { return canAdvanceLegacy(previous, next); }
    if (!isRecovery(next) || next.generation < previous.generation || next.rulesVersion !== previous.rulesVersion ||
        next.watermark < previous.watermark || next.warmupStart < previous.warmupStart ||
        previous.sources.length !== next.sources.length) { return false; }
    const sources = new Map(next.sources.map(row => { return [row.sourceId, row]; }));
    return previous.sources.every(row => {
        const updated = sources.get(row.sourceId);
        return updated?.incarnation === row.incarnation && BigInt(updated.nextOffset) >= BigInt(row.nextOffset) &&
            BigInt(updated.replayOffset) >= BigInt(row.replayOffset) &&
            (row.replayEventId === undefined || updated.replayOffset !== row.replayOffset || updated.replayEventId === row.replayEventId) &&
            (row.lastAppliedEventId === undefined || updated.lastAppliedEventId !== undefined &&
                (updated.nextOffset !== row.nextOffset || updated.lastAppliedEventId === row.lastAppliedEventId));
    });
}
