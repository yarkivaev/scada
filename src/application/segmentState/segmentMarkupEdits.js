import { commandError } from './segmentCommand.js';

const rebaseLimit = 32;
const markupFieldCapacity = 128;

export function markupFieldKey({ segmentId, field }) { return JSON.stringify([segmentId, field]); }

export function independentMarkup({ markup, segments, retire, checkpoint }) {
    return markup.length > 0 && markup.every(row => { return row.field !== undefined; })
        && !segments.length && !retire.length && checkpoint === undefined;
}

function intersects(left, right) { return left.start < right.end && right.start < left.end; }

export async function checkMarkupBase(command, current, readChange) {
    const { targetId, expectedRevision, markup } = command;
    const distance = current - expectedRevision;
    if (distance === 0) { return; }
    if (distance < 0 || distance > rebaseLimit || !independentMarkup(command)) {
        throw commandError('STALE_TARGET', 'Target changed after the command was calculated');
    }
    const changes = await Promise.all(Array.from({ length: distance }, (entry, index) => {
        return readChange(targetId, expectedRevision + index + 1);
    }));
    if (changes.some((change, index) => { return change?.targetId !== targetId || change.position !== expectedRevision + index + 1; })) {
        throw commandError('STALE_TARGET', 'Cannot establish intervening target changes');
    }
    const overlaps = changes.some(change => {
        return change.markup.some(other => {
            return markup.some(patch => {
                return patch.segmentId === other.segmentId
                    && (other.field === undefined || patch.field === other.field && intersects(patch, other));
            });
        });
    });
    if (overlaps) { throw commandError('MARKUP_CONFLICT', 'An intervening operator edit affects this field and interval'); }
}

export function markupFieldsAfter(updates, fields) {
    const changedIds = new Set(updates.map(row => { return row.annotationId; }));
    const next = new Map([...fields].map(([key, marks]) => {
        return [key, marks.filter(mark => { return !changedIds.has(mark.annotationId); })];
    }));
    const activeChanges = updates.filter(row => { return row.field !== undefined && row.value !== null; });
    for (const { annotationId, segmentId, field, start, end } of activeChanges) {
        const active = next.get(markupFieldKey({ segmentId, field }));
        const interval = { annotationId, start, end };
        if (active.some(mark => { return intersects(mark, interval); })) {
            throw commandError('MARKUP_CONFLICT', 'An active operator edit overlaps this field and interval');
        }
        if (active.length >= markupFieldCapacity) {
            throw commandError('MARKUP_FIELD_CAPACITY', 'This segment and field has too many active intervals');
        }
        active.push(interval);
    }
    return next;
}
