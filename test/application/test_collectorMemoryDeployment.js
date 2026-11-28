import assert from 'node:assert/strict';
import { collectorMemoryDeployment } from '../../src/application/deploy/controlPlan.js';

describe('memory collector deployment', () => {
    const config = { agentImage: 'example.invalid/worker:1', queueMaxBytes: 8192, queueMaxRecords: 32, prefix: '/fixture' };
    it('projects per-node budgets and temporary scratch for the memory runtime', () => {
        const node = { id: 'reader-a', agent: { queueMaxRecords: 16 } };
        const result = collectorMemoryDeployment(config, node, {
            endpoints: 'https://reader-a:2379', brokerEndpoints: { BROKER: 'amqp://reader-a' }, extraEnv: { LOCAL_PORT: '9090' }
        });
        assert.equal(result.env.COLLECTOR_QUEUE_MAX_BYTES, '8192');
        assert.equal(result.env.COLLECTOR_QUEUE_MAX_RECORDS, '16');
        assert.equal(result.env.LOCAL_PORT, '9090');
        assert.equal(result.env.COLLECTOR_ASSIGNMENT_FILE, undefined);
        assert.equal(result.env.COLLECTOR_SPOOL_DIR, undefined);
        assert.equal(result.env.TMPDIR, '/tmp');
        assert.deepEqual(result.volumes, [{ name: 'collector-tmp', emptyDir: { medium: 'Memory', sizeLimit: '64Mi' } }]);
    });
});
