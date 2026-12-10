import openIsolatedSegmentState from '../../../application/segmentState/openIsolatedSegmentState.js';
import processingCheckpointStore from './processingCheckpoint.js';
import { parseProcessingCheckpoint, processingCheckpointActions } from '../../../application/streamProcessing/checkpointIdentity.js';
import { buildWorkerCheckpointEvidence, evidenceFields, evidencePath } from './workerCheckpointEvidence.js';

const phaseEvidence = { build: buildWorkerCheckpointEvidence, parse: evidenceFields, path: evidencePath };

export const workerCheckpointActions = [...processingCheckpointActions, 'evidence'];

export function parseWorkerCheckpoint(action, input) {
    return parseProcessingCheckpoint(action, input, phaseEvidence.parse);
}

export default function workerCheckpointStore(call, options) {
    return processingCheckpointStore(call, { prefix: '/scada/segment-state', ...options, evidence: phaseEvidence, legacyTaskOwnership: true });
}

export async function openEdgeWorkerCheckpoint({ controlCall, stateCall, controlKey, ...options }) {
    await openIsolatedSegmentState({ controlCall, stateCall, controlKey, prefix: options.prefix });
    return workerCheckpointStore(stateCall, options);
}
