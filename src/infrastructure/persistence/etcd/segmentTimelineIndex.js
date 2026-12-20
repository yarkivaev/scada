import { commandError } from '../../../application/segmentState/segmentCommand.js';

export function encodeKey(value) { return Buffer.from(value).toString('base64'); }

// Invert the complete signed JS safe-integer domain without losing precision.
// Open ends sort before every finite end.
export function inverse(time) {
    if (time === null) { return '00000000000000000'; }
    if (!Number.isSafeInteger(time)) { throw new RangeError('Invalid timeline timestamp'); }
    return String(9007199254740992n - BigInt(time)).padStart(17,'0');
}

function keys(root,row) {
    if (!row || row.retired || row.data?.phaseObservation === true) { return []; }
    const id = encodeURIComponent(row.segmentId);
    return [`${root}/starts/${inverse(row.start)}/${id}`,`${root}/ends/${inverse(row.end)}/${id}`];
}

function put(path,value) {
    return {request_put:{key:encodeKey(path), value:encodeKey(JSON.stringify(value))}};
}

export function checkIndex(head,indexed) {
    if (head.revision && head.timeIndex !== (indexed ? 1 : undefined)) {
        throw commandError('INDEX_GENERATION_MISMATCH','Timeline indexing requires a new fully populated generation');
    }
}

export function indexWrites(root,event,view) {
    const changes = [];
    for (const row of event.segments) {
        const previous = view.segments.get(row.segmentId);
        const next = keys(root,row);
        for (const path of keys(root,previous)) {
            if (!next.includes(path)) { changes.push({request_delete_range:{key:encodeKey(path)}}); }
        }
        for (const path of next) {
            if (!previous || previous.start !== row.start || !keys(root,previous).includes(path)) {
                changes.push(put(path,[row.start,row.segmentId]));
            }
        }
    }
    for (const row of event.markup) {
        changes.push(put(`${root}/labels/${encodeURIComponent(row.segmentId)}/${encodeURIComponent(row.annotationId)}`,row));
    }
    return changes;
}
