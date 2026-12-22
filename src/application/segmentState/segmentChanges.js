import { randomUUID } from 'node:crypto';
import { commandError } from './segmentCommand.js';
import { markupFieldsAfter } from './segmentMarkupEdits.js';

function checkedVersion(previous, id, expected) {
    if (id && (!previous || previous.revision !== expected || previous.retired)) {
        throw commandError('STALE_ENTITY', 'The referenced entity or revision is no longer current');
    }
    if (!id && expected !== undefined) { throw commandError('INVALID_REVISION', 'A new entity cannot have an expected revision'); }
}

function applySegment(change, known, retired) {
    const { segmentId, expectedRevision, start, end, state, data, predecessorIds } = change;
    if (change.importId && known.get(change.importId)) {
        throw commandError('IDENTITY_IN_USE','An imported segment cannot replace a current or retired ID');
    }
    const previous = known.get(segmentId);
    checkedVersion(previous, segmentId, expectedRevision);
    if (previous && state !== previous.state) {
        throw commandError('SEGMENT_STATE_REPLACED', 'A replacement state must retire the old ID and create a new segment');
    }
    if (end !== null && end <= start) { throw commandError('INVALID_INTERVAL', 'Segment interval is empty or reversed'); }
    const point = data?.phaseObservation === true;
    if (previous?.data?.phaseObservation === true || point && (end !== null || predecessorIds
        || previous && (previous.end !== null || previous.start !== start))) {
        throw commandError('INVALID_INTERVAL', 'A phase observation must be a single instant');
    }
    if (predecessorIds && (previous || predecessorIds.some(id => { return !retired.has(id); }))) {
        throw commandError('INVALID_LINEAGE', 'A new segment can only derive from segments retired in this command');
    }
    return {
        ...previous, segmentId: segmentId ?? change.importId ?? randomUUID(), start, end, state,
        ...(data !== undefined && { data: point ? { ...previous?.data, ...data } : data }),
        revision: (previous?.revision ?? 0) + 1, predecessorIds: predecessorIds ?? previous?.predecessorIds ?? [], retired: false
    };
}

function retireSegment({ segmentId, expectedRevision }, known) {
    const previous = known.get(segmentId);
    checkedVersion(previous, segmentId, expectedRevision);
    return { ...previous, revision: previous.revision + 1, retired: true };
}

function checkMarkupIdentity({ segmentId, field, start, end }, previous) {
    if (previous && previous.segmentId !== segmentId) {
        throw commandError('ANNOTATION_TARGET_CHANGED', 'An annotation edit must address its established segment');
    }
    if (previous && previous.field !== field) {
        throw commandError('ANNOTATION_FIELD_CHANGED', 'An annotation edit must address its established field');
    }
    if (field !== undefined && previous && (start !== previous.start || end !== previous.end)) {
        throw commandError('ANNOTATION_INTERVAL_CHANGED', 'Replace the annotation to change its interval');
    }
    if (field !== undefined && previous?.value === null) {
        throw commandError('STALE_ENTITY', 'The annotation has already been deleted');
    }
}

function applyMarkup(change, segments, annotations) {
    const { annotationId, segmentId, expectedRevision, expectedSegmentRevision, field, start, end, value, data } = change;
    const previous = annotations.get(annotationId);
    const segment = segments.get(segmentId);
    checkedVersion(previous, annotationId, expectedRevision);
    checkedVersion(segment, segmentId, expectedSegmentRevision);
    checkMarkupIdentity(change, previous);
    if (value === null && !previous || end <= start || value !== null && (start < segment.start || segment.end !== null && end > segment.end)) {
        throw commandError('INVALID_ANNOTATION', 'Annotation interval or deletion is invalid');
    }
    return { annotationId: annotationId ?? randomUUID(), revision: (previous?.revision ?? 0) + 1, segmentId, start, end, value,
        ...(field !== undefined && { field }), ...(data !== undefined && { data }) };
}

export default function segmentChanges(command, view) {
    if (command.markup.length && (command.segments.length || command.retire.length)) {
        throw commandError('MIXED_COMMAND', 'A markup command cannot replace phase geometry');
    }
    const retired = new Set(command.retire.map(row => { return row.segmentId; }));
    const segments = command.segments.map(change => { return applySegment(change, view.segments, retired); });
    const markup = command.markup.map(change => { return applyMarkup(change, view.segments, view.markup); });
    return {
        segments: [...segments, ...command.retire.map(change => { return retireSegment(change, view.segments); })],
        segmentIds: segments.map(row => { return row.segmentId; }),
        markup,
        markupFields: markupFieldsAfter(markup, view.markupFields ?? new Map())
    };
}
