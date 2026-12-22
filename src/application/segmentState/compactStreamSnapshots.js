import { parseProcessingCheckpoint } from '../streamProcessing/checkpointIdentity.js';
import segmentCommand, { commandError } from './segmentCommand.js';
import { isAnchoredStreamRecovery } from './streamRecoveryCheckpoint.js';

/**
 * Segments and the recovery frontier share the canonical transaction. The
 * gateway owns the target writer while the JVM holds the assignment lease.
 * The latter must still be live when the canonical transaction executes.
 */
export default function compactStreamSnapshots({ targetId, workerTargetId, workers, snapshot, commit }) {
    async function identityFor(input) {
        const identity = parseProcessingCheckpoint('load', input);
        if (identity.targetId !== workerTargetId) {
            throw commandError('STALE_OWNERSHIP', 'Worker is not assigned to this recovery target');
        }
        return { identity, processing: await workers.activeFence(identity) };
    }

    return {
        async load(input) {
            await identityFor(input);
            return await snapshot(targetId);
        },
        async commit(input, changes) {
            const { identity, processing } = await identityFor(input);
            const command = segmentCommand(changes);
            if (command.targetId !== targetId || command.sourceRevisions.length
                || !isAnchoredStreamRecovery(command.checkpoint) || command.checkpoint.rollback
                || command.checkpoint.generation !== identity.generation) {
                throw commandError('INVALID_STREAM_RECOVERY', 'Recovery command must match the current assignment and input anchors');
            }
            return await commit(command, { processing });
        }
    };
}
