import { checkpointTask, validId, validTask } from '../../../application/streamProcessing/checkpointIdentity.js';
import { processingError } from '../../../application/streamProcessing/processingError.js';
import { jsonDigest } from '../../replication/canonicalJSON.js';

export function producerKey(prefix, producer) {
    if (!producer) { return null; }
    if (!validTask(producer.task) || !validId(producer.targetId) || !validId(producer.producerTargetId)
        || producer.targetId === producer.producerTargetId) {
        throw new TypeError('Invalid reserved producer checkpoint target');
    }
    return `${prefix}/targets/${encodeURIComponent(producer.producerTargetId)}/head`;
}

export function checkpointAddresses(prefix, identity, producer, evidenceRoot, legacy) {
    const taskKey = jsonDigest(identity.task);
    if (producer && (identity.targetId !== producer.targetId || taskKey !== jsonDigest(checkpointTask(producer.task)))) {
        throw processingError('STALE_OWNERSHIP', 'Worker checkpoint ownership is no longer current');
    }
    const root = `${prefix}/worker-checkpoints/${encodeURIComponent(identity.targetId)}`;
    const run = `${root}/${taskKey}`;
    // Existing phase workers have a task-scoped persisted lease; new processors fence the whole target.
    const lock = legacy ? run : root;
    return { owner: `${lock}/owner`, generation: `${lock}/generation`, checkpoint: `${run}/checkpoint`, legacy, taskKey,
        evidenceStart: producer && evidenceRoot && `${run}/first-certified-output`,
        producer: producerKey(prefix, producer), producerTargetId: producer?.producerTargetId,
        evidence: identity.outputId && producer && `${evidenceRoot}/${identity.outputId}` };
}

export function ownerMatches(keys, owner, identity) {
    return owner?.generation === identity.generation && owner.sessionId === identity.sessionId
        && (keys.legacy || owner.taskKey === keys.taskKey);
}

export function assignmentGeneration(keys, assigned, requestedGeneration) {
    if (keys.legacy) { return assigned ?? 0; }
    if (assigned?.generation === requestedGeneration && assigned.taskKey !== keys.taskKey) {
        throw processingError('STALE_OWNERSHIP', 'This generation is assigned to a different processing run');
    }
    return assigned?.generation ?? 0;
}

export function assignmentValue(keys, generation) {
    return keys.legacy ? generation : { generation, taskKey: keys.taskKey };
}
