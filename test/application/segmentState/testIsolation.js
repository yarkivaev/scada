import assert from 'node:assert/strict';

describe('segment state storage isolation', () => {
    let openIsolatedSegmentState;
    before(async () => {
        ({ default: openIsolatedSegmentState } = await import('../../../src/application/segmentState/openIsolatedSegmentState.js'));
    });

    function endpoint(clusterId) {
        return async (route, request) => {
            assert.equal(route, '/v3/kv/range');
            assert.equal(typeof request.key, 'string');
            assert.notEqual(request.serializable, true);
            return { header: { cluster_id: clusterId } };
        };
    }

    it('refuses aliases or different prefixes for the same etcd cluster', async () => {
        await assert.rejects(openIsolatedSegmentState({
            controlCall: endpoint('14841639068965178418'),
            stateCall: endpoint('14841639068965178418'),
            prefix: '/dedicated-prefix'
        }), { code: 'SEGMENT_CONTROL_CLUSTER_SHARED' });
    });

    it('requires positive cluster identity evidence and builds ports only for separate clusters', async () => {
        await assert.rejects(openIsolatedSegmentState({ controlCall: endpoint('1'), stateCall: endpoint(undefined) }),
            { code: 'SEGMENT_CLUSTER_ID_MISSING' });
        const { authority, store } = await openIsolatedSegmentState({ controlCall: endpoint('1'), stateCall: endpoint('2') });
        assert.equal(typeof authority.commit, 'function');
        assert.equal(typeof store.claimMarkup, 'function');
    });
});
