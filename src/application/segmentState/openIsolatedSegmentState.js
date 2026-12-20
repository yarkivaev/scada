import segmentAuthority from './segmentAuthority.js';
import etcdSegmentStore from '../../infrastructure/persistence/etcd/segmentStore.js';
import { assertSeparateEtcd } from '../../infrastructure/persistence/etcd/separateEtcd.js';

/** Verify isolation using linearizable requests with credentials restricted to each cluster's own key prefix. */
export default async function openIsolatedSegmentState({
    controlCall, stateCall, controlKey = '/scada/control/catalog', prefix = '/scada/segment-state', ttl, indexed, commandArchive
}) {
    const store = etcdSegmentStore(stateCall, { prefix, ttl, indexed, commandArchive });
    const clusterId = await assertSeparateEtcd(controlCall, stateCall, controlKey, `${prefix}/identity`, {
        missingCode: 'SEGMENT_CLUSTER_ID_MISSING', sharedCode: 'SEGMENT_CONTROL_CLUSTER_SHARED'
    });
    return { store, authority: segmentAuthority(store), clusterId };
}
