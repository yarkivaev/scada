import { z } from 'zod';
import { parseStreamOffset } from '../streamProcessing/streamCursor.js';

const kind = 'rabbitmq-stream-recovery-v1';
const id = z.string().min(1).max(240);
const offset = z.string().refine(value => {
    try { parseStreamOffset(value); return true; } catch { return false; }
});
const source = z.strictObject({
    sourceId: id, incarnation: id, replayOffset: offset, nextOffset: offset, lastAppliedEventId: id.optional()
}).refine(row => { return row.nextOffset !== '0' || row.lastAppliedEventId === undefined; });
const recovery = z.strictObject({
    kind: z.literal(kind),
    generation: z.number().int().positive(),
    rulesVersion: id,
    warmupStart: z.number().int(),
    watermark: z.number().int(),
    sources: z.array(source).min(1).max(16)
});

function isRecovery(checkpoint) { return checkpoint?.kind === kind; }

function validCoverage({ sources, warmupStart, watermark }) {
    return warmupStart <= watermark && new Set(sources.map(row => { return row.sourceId; })).size === sources.length &&
        sources.every(row => { return BigInt(row.replayOffset) <= BigInt(row.nextOffset); });
}

/** Existing checkpoint formats stay valid. A Stream recovery must retain a replayable prefix. */
export function parseStreamRecovery(checkpoint) {
    if (!isRecovery(checkpoint)) { return checkpoint; }
    return recovery.refine(validCoverage, 'Invalid Stream replay coverage').parse(checkpoint);
}

/** Changes to the input journals or rules require an explicit recovery procedure. */
export function canAdvanceStreamRecovery(previous, next) {
    if (!isRecovery(previous) || next === undefined) { return true; }
    if (!isRecovery(next) || next.generation < previous.generation || next.rulesVersion !== previous.rulesVersion ||
        next.watermark < previous.watermark || next.warmupStart < previous.warmupStart ||
        previous.sources.length !== next.sources.length) { return false; }
    const sources = new Map(next.sources.map(row => { return [row.sourceId, row]; }));
    return previous.sources.every(row => {
        const updated = sources.get(row.sourceId);
        return updated?.incarnation === row.incarnation && BigInt(updated.nextOffset) >= BigInt(row.nextOffset) &&
            BigInt(updated.replayOffset) >= BigInt(row.replayOffset) &&
            (row.lastAppliedEventId === undefined || updated.lastAppliedEventId !== undefined &&
                (updated.nextOffset !== row.nextOffset || updated.lastAppliedEventId === row.lastAppliedEventId));
    });
}
