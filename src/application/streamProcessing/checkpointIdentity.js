import { processingError } from './processingError.js';

export const workerCheckpointLimit = 512 * 1024;

export const processingCheckpointActions = ['claim', 'load', 'commit', 'renew', 'release'];

export function validId(value) { return typeof value === 'string' && value.trim().length > 0 && value.length <= 240; }
export function validTask(task) {
    return [task?.processorId ?? task?.machineId, task?.source, task?.runId].every(validId)
        && (task.processorId === undefined || task.machineId === undefined || task.processorId === task.machineId);
}

// Retain the original digest fields so existing task keys survive the naming change.
export function checkpointTask({ processorId, machineId, source, runId }) {
    return { machineId: processorId ?? machineId, source, runId };
}

function inputRevision(action, expectedRevision) {
    if (action === 'claim') { return 0; }
    if (action === 'commit' && Number.isSafeInteger(expectedRevision) && expectedRevision >= 0
        && expectedRevision < Number.MAX_SAFE_INTEGER) { return expectedRevision + 1; }
    throw processingError('BAD_REQUEST', 'Invalid expected worker checkpoint revision');
}

function checkCheckpoint(checkpoint, revision) {
    if (!checkpoint || checkpoint.revision !== revision || Array.isArray(checkpoint)) {
        throw processingError('BAD_REQUEST', 'Invalid worker checkpoint revision');
    }
    if (Buffer.byteLength(JSON.stringify(checkpoint)) > workerCheckpointLimit) {
        throw processingError('BODY_TOO_LARGE', 'Worker checkpoint exceeded its byte limit');
    }
}

export function parseProcessingCheckpoint(action, input, parseEvidence) {
    const { targetId, task, generation, sessionId, expectedRevision, checkpoint } = input ?? {};
    if ((!processingCheckpointActions.includes(action) && !(action === 'evidence' && parseEvidence)) || !validId(targetId) || !validTask(task) || !validId(sessionId)
        || !Number.isSafeInteger(generation) || generation < 1) {
        throw processingError('BAD_REQUEST', 'Invalid worker checkpoint identity');
    }
    if (action === 'claim' || action === 'commit') { checkCheckpoint(checkpoint, inputRevision(action, expectedRevision)); }
    return { targetId, task: checkpointTask(task), generation, sessionId, expectedRevision, checkpoint,
        ...(action === 'evidence' && parseEvidence({ ...input, task: checkpointTask(task) })) };
}
