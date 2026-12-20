import { z } from 'zod';
import { parseStreamRecovery } from './streamRecoveryCheckpoint.js';

const id = z.string().min(1).max(240);
const position = z.number().int().nonnegative();
const version = position.positive();
const timestamp = z.number().int();

const segment = z.strictObject({
    segmentId: id.optional(),
    importId: z.uuid().optional(),
    expectedRevision: version.optional(),
    start: timestamp,
    end: timestamp.nullable(),
    state: z.string().min(1).max(160),
    predecessorIds: z.array(id).max(32).optional(),
    data: z.json().optional()
});

const retire = z.strictObject({ segmentId: id, expectedRevision: version });
const markup = z.strictObject({
    annotationId: id.optional(),
    expectedRevision: version.optional(),
    segmentId: id,
    expectedSegmentRevision: version,
    field: id.optional(),
    start: timestamp,
    end: timestamp,
    value: z.string().max(160).nullable(),
    data: z.json().optional()
});

const command = z.strictObject({
    targetId: id,
    commandId: id,
    expectedRevision: position,
    segments: z.array(segment).max(32).default([]),
    retire: z.array(retire).max(32).default([]),
    markup: z.array(markup).max(32).default([]),
    sourceRevisions: z.array(z.strictObject({ targetId: id, expectedRevision: position })).max(16).default([]),
    previousRulesVersion: id.optional(),
    checkpoint: z.json().transform(parseStreamRecovery).optional()
});

export function commandError(code, message) {
    return Object.assign(new Error(message), { code });
}

function duplicate(values) {
    const ids = values.filter(Boolean);
    return new Set(ids).size !== ids.length;
}

export default function segmentCommand(value) {
    const parsed = command.parse(value);
    const { segments, retire: retired, markup: annotations, checkpoint } = parsed;
    const targets = parsed.sourceRevisions.map(source => { return source.targetId; });
    if (targets.includes(parsed.targetId) || duplicate(targets)) {
        throw commandError('INVALID_DEPENDENCIES', 'Source target revisions must be distinct and independent of the result target');
    }
    if (Buffer.byteLength(JSON.stringify(parsed)) > 128 * 1024 || segments.length + retired.length + annotations.length > 32) {
        throw commandError('COMMAND_CAPACITY', 'Segment state command exceeds its transaction budget');
    }
    if (segments.some(row => { return row.importId && (row.segmentId || row.expectedRevision || row.predecessorIds); })) {
        throw commandError('INVALID_IMPORT','Import can only create a new root');
    }
    if (duplicate([...segments, ...retired].map(row => { return row.segmentId ?? row.importId; }))
        || duplicate(annotations.map(row => { return row.annotationId; }))) {
        throw commandError('DUPLICATE_CHANGE', 'An entity can change at most once per command');
    }
    if (segments.length + retired.length + annotations.length === 0 && checkpoint === undefined) {
        throw commandError('EMPTY_COMMAND', 'Segment state command has no changes');
    }
    return parsed;
}
