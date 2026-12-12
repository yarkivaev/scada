export { default as createStreamProcessor } from './streamProcessor.js';
export { default as processingCheckpointStore, openProcessingCheckpoint } from '../../infrastructure/persistence/etcd/processingCheckpoint.js';
export { advanceStreamPosition, resumeStreamOffset } from './streamCursor.js';
