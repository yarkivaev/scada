import { errorResponse, jsonResponse } from '@yarkivaev/simple-server';

function canonicalInput({ segmentId, expectedRevision, commandId }) {
    return typeof segmentId === 'string' && segmentId.length > 0 && segmentId.length <= 240
        && typeof commandId === 'string' && commandId.length > 0 && commandId.length <= 240
        && Number.isSafeInteger(expectedRevision) && expectedRevision > 0;
}

async function writeCanonical(canonical, parsed, { audit, res, rejectTags }) {
    const receipt = await canonical.replay?.(parsed, audit);
    if (receipt) { return jsonResponse(receipt).send(res); }
    const row = await canonical.rowById(parsed.segmentId);
    if (!row) { return errorResponse('NOT_FOUND', 'Segment ID was not found', 404).send(res); }
    if (parsed.annotationEdits === undefined && await rejectTags(row)) { return undefined; }
    return jsonResponse(await canonical.update(parsed, audit)).send(res);
}

export default async function sendCanonical(canonical, parsed, { gate, res, rejectTags }) {
    if (!canonical) { return errorResponse('SERVICE_UNAVAILABLE', 'Canonical timeline is unavailable', 503).send(res); }
    if (!canonicalInput(parsed)) {
        return errorResponse('BAD_REQUEST', 'Segment ID, expected revision and command ID are required', 400).send(res);
    }
    const audit = await gate.resolve(parsed);
    if (canonical.forward) { return jsonResponse(await canonical.forward(parsed, audit)).send(res); }
    return writeCanonical(canonical, parsed, {audit,res,rejectTags});
}



export function sendCanonicalError(res, err) {
    if (['CONFLICT', 'STALE_ENTITY', 'STALE_TARGET', 'COMMAND_ID_REUSED', 'MARKUP_CONFLICT',
        'ANNOTATION_FIELD_CHANGED', 'ANNOTATION_INTERVAL_CHANGED', 'ANNOTATION_TARGET_CHANGED'].includes(err.code)) {
        errorResponse(err.code, err.message, 409).send(res);
        return true;
    }
    if (['MARKUP_LEADER_REQUIRED', 'WRITER_REQUIRED', 'ARCHIVE_BEHIND'].includes(err.code)) {
        errorResponse(err.code, err.message, 503).send(res);
        return true;
    }
    if (err.name === 'ZodError' || ['INVALID_ANNOTATION', 'COMMAND_CAPACITY'].includes(err.code)) {
        errorResponse('BAD_REQUEST', 'Invalid segment markup', 400).send(res);
        return true;
    }
    return false;
}
