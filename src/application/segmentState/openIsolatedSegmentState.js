import segmentAuthority from './segmentAuthority.js';
import { commandError } from './segmentCommand.js';
import etcdSegmentStore from '../../infrastructure/persistence/etcd/segmentStore.js';

async function clusterId(call, key) {
    const response = await call('/v3/kv/range', { key: Buffer.from(key).toString('base64') });
    const id = response.header?.cluster_id;
    if (typeof id !== 'string' || !/^[1-9][0-9]*$/u.test(id)) {
        throw commandError('SEGMENT_CLUSTER_ID_MISSING', 'The etcd gateway did not identify its cluster');
    }
    return id;
}

/** Verify isolation using linearizable requests with credentials restricted to each cluster's own key prefix. */
export default async function openIsolatedSegmentState({
    controlCall, stateCall, controlKey = '/scada/control/catalog', prefix = '/scada/segment-state', ttl
}) {
    const store = etcdSegmentStore(stateCall, { prefix, ttl });
    const [controlId, stateId] = await Promise.all([
        clusterId(controlCall, controlKey), clusterId(stateCall, `${prefix}/identity`)
    ]);
    if (controlId === stateId) {
        throw commandError('SEGMENT_CONTROL_CLUSTER_SHARED', 'Segment state requires a separate etcd cluster');
    }
    return { store, authority: segmentAuthority(store), clusterId: stateId };
}
