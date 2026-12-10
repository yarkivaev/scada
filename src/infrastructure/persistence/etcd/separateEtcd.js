import { processingError } from '../../../application/streamProcessing/processingError.js';

async function clusterId(call, key, missingCode) {
    const response = await call('/v3/kv/range', { key: Buffer.from(key).toString('base64') });
    const id = response.header?.cluster_id;
    if (typeof id !== 'string' || !/^[1-9][0-9]*$/u.test(id)) {
        throw processingError(missingCode, 'The etcd gateway did not identify its cluster');
    }
    return id;
}

export async function assertSeparateEtcd(controlCall, stateCall, controlKey, stateKey, {
    missingCode = 'PROCESSING_CLUSTER_ID_MISSING', sharedCode = 'PROCESSING_CONTROL_CLUSTER_SHARED'
} = {}) {
    const [controlId, stateId] = await Promise.all([
        clusterId(controlCall, controlKey, missingCode), clusterId(stateCall, stateKey, missingCode)
    ]);
    if (controlId === stateId) {
        throw processingError(sharedCode, 'Processing state requires a separate etcd cluster');
    }
    return stateId;
}
