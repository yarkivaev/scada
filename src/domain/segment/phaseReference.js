import { intersects, intervalRelation, nested } from './intervalRelation.js';

function invalidReference() {
    return Object.assign(new RangeError('Invalid phase reference'), {
        routeStatus:400,routeCode:'BAD_REQUEST',permanent:true
    });
}

export function readPhaseReference(phase) {
    if (phase === undefined) { return undefined; }
    if (!phase || typeof phase !== 'object' || (phase.name !== undefined && typeof phase.name !== 'string')) {
        throw invalidReference();
    }
    const normalized = {start_time:phase.start,end_time:phase.end,name:phase.name};
    try { intervalRelation(normalized,normalized); }
    catch { throw invalidReference(); }
    return {...normalized,start_time:new Date(normalized.start_time),end_time:new Date(normalized.end_time)};
}

export function phaseReferenceWire(reference) {
    return {start:new Date(reference.start_time).toISOString(),end:new Date(reference.end_time).toISOString(),name:reference.name};
}

export function uniquePhase(rows, reference) {
    const matches = rows.filter(row => {
        return (row.kind ?? 'phase') === 'phase' && (reference.name === undefined || row.name === reference.name) &&
            intersects(row,reference);
    });
    if (matches.length !== 1 || !nested(matches[0],reference)) {
        throw Object.assign(new RangeError('Phase reference no longer identifies one interval'), {
            statusCode:409,routeStatus:409,routeCode:'PHASE_REFERENCE_CONFLICT',
            writeCode:'PHASE_REFERENCE_CONFLICT',permanent:true
        });
    }
    return matches[0];
}
