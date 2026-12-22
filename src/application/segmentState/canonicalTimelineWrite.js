import { z } from 'zod';
import segmentCommand, { commandError } from './segmentCommand.js';

const id = z.string().min(1).max(240);
const tag = z.string().max(160);
const properties = z.record(z.string(), z.json());
const split = z.object({ start: z.union([z.string(), z.number()]), end: z.union([z.string(), z.number()]),
    tag: tag.default(''), properties: properties.optional() });
const draft = z.object({ commandId: id, segmentId: id, expectedRevision: z.number().int().positive(),
    targetRevision: z.number().int().positive(), tags: z.array(tag).max(32).default([]),
    properties: properties.default({}), splits: z.array(split).min(1).max(32).optional() });
const fieldEdit = z.object({ field: id, start: z.number().int(), end: z.number().int(), value: tag.nullable(),
    annotationId: id.optional(), expectedRevision: z.number().int().positive().optional() });
const fieldPatch = z.object({ commandId: id, segmentId: id, expectedRevision: z.number().int().positive(),
    targetRevision: z.number().int().positive(), annotationEdits: z.array(fieldEdit).min(1).max(32) });

function intervalPlan(draftPatch, segment, decidedAt) {
    const end = segment.end ?? decidedAt.getTime();
    if (!draftPatch.splits) { return [{ start: segment.start, end, tags: draftPatch.tags, properties: draftPatch.properties }]; }
    const intervals = draftPatch.splits.map(piece => {
        return { start: new Date(piece.start).getTime(), end: new Date(piece.end).getTime(),
            tags: piece.tag ? [piece.tag] : [], properties: piece.properties ?? draftPatch.properties };
    });
    if (intervals.some((part, index) => {
        return !(part.start < part.end) || part.start !== (index ? intervals[index - 1].end : segment.start);
    }) || (segment.end === null ? intervals.at(-1).end > end : intervals.at(-1).end !== end)) {
        throw commandError('INVALID_ANNOTATION', 'Split boundaries must cover the selected segment in order');
    }
    return intervals;
}

function patchRequest(targetId, input, audit) {
    if (input.annotationEdits && ['tags', 'splits', 'properties'].some(key => { return Object.hasOwn(input, key); })) {
        throw commandError('INVALID_ANNOTATION', 'A field edit must not include a whole-segment retag');
    }
    const schema = input.annotationEdits === undefined ? draft : fieldPatch;
    return { targetId, ...schema.parse(input), operator: audit.id ?? audit.displayName };
}

function operatorRecord(audit) {
    return { ...(audit.id !== undefined && { id: audit.id }), displayName: audit.displayName, decidedAt: audit.decidedAt.toISOString() };
}

function planFields(patch, audit) {
    const { targetId, commandId, targetRevision, segmentId, expectedRevision, annotationEdits } = patch;
    const actor = operatorRecord(audit);
    return segmentCommand({ targetId, commandId, expectedRevision: targetRevision,
        markup: annotationEdits.map(edit => { return { ...edit, segmentId, expectedSegmentRevision: expectedRevision, data: { audit: actor } }; }) });
}

async function currentSnapshot({ archive, authority }, patch) {
    const { targetId, targetRevision, segmentId, expectedRevision } = patch;
    const head = await authority.readTarget(targetId);
    if (head.revision !== targetRevision) { throw commandError('STALE_TARGET', 'The timeline changed after it was shown'); }
    const snapshot = await archive.timelineSnapshot(targetId, { segmentId });
    if (snapshot.position !== targetRevision) {
        throw commandError('ARCHIVE_BEHIND', 'The canonical timeline replica has not reached the target revision');
    }
    if (snapshot.segments[0]?.revision !== expectedRevision) {
        throw commandError('STALE_ENTITY', 'The edited segment changed or was retired');
    }
    return snapshot;
}

function plan(patch, audit, { segments: [segment], markup }) {
    const { targetId, commandId, segmentId, targetRevision, expectedRevision } = patch;
    const operator = operatorRecord(audit);
    const expired = markup.filter(mark => { return mark.segmentId === segmentId && mark.field === undefined && mark.value !== null; }).map(mark => {
        const { annotationId, start, end, revision } = mark;
        return { annotationId, expectedRevision: revision, segmentId, expectedSegmentRevision: expectedRevision, start, end, value: null };
    });
    const current = intervalPlan(patch, segment, audit.decidedAt).map(({ start, end, tags, properties: fields }) => {
        return { segmentId, expectedSegmentRevision: expectedRevision, start, end, value: tags[0] ?? '',
            data: { tags, properties: fields, audit: operator,
                ...(segment.end === null && end === (patch.splits ? new Date(patch.splits.at(-1).end).getTime()
                    : audit.decidedAt.getTime()) && { followsPhaseEnd: true }) } };
    });
    return segmentCommand({ targetId, commandId, expectedRevision: targetRevision, markup: [...expired, ...current] });
}

export default function canonicalTimelineWrite({ targetId, archive, authority, store, commit }) {
    return {
        async replay(input, audit) {
            const patch = patchRequest(targetId, input, audit);
            if (!await store.readPreparedCommand(patch)) { return null; }
            if (patch.annotationEdits) {
                const refusal = await authority.readMarkupRefusal(targetId, input.commandId);
                if (refusal) { throw commandError(refusal.code, refusal.message); }
            }
            const receipt = await authority.readReceipt(targetId, input.commandId);
            return receipt?.result ?? null;
        },
        async update(input, audit) {
            const patch = patchRequest(targetId, input, audit);
            const { command } = await store.prepareCommand(patch, async () => {
                if (patch.annotationEdits) { return { command: planFields(patch, audit) }; }
                return { command: plan(patch, audit, await currentSnapshot({ archive, authority }, patch)) };
            });
            return commit(command);
        }
    };
}
