import controlStore from '../../../src/application/control/controlStore.js';
import assert from 'node:assert/strict';
import { edgeController } from '../../../src/application/control/edgeController.js';

const settings = { node: 'alpha', topology: {}, allowWrites: true };
const env = { CONTROL_NODE_ID: 'alpha', EDGE_SCHEDULER_ENABLED: 'true', CONTROL_CLASSIFY_APPLY: 'false', QUEUE_ETCD_PASSWORD: 'private' };

describe('unified edge controller', () => {
    it('keeps unrelated queue state out of scheduler revision comparisons', async () => {
        function row(key, value) {
            return { key: Buffer.from(`/plant/${key}`).toString('base64'), value: Buffer.from(value).toString('base64'), mod_revision: '12' };
        }
        const call = async () => { return { kvs: [row('other', 'opaque'), row('assignments/a', '{}')] }; };
        const view = await controlStore(call, '/plant', { assignmentsOnly: true }).read();
        assert.deepEqual(view.revisions, { 'assignments/a': '12' });
        assert.deepEqual(view.assignments, { a: {} });
    });
    it('isolates loop failures, credentials and drains both services once', async () => {
        const stopped = [];
        let broker;
        let run;
        const host = await edgeController(env, settings, {
            queues(input, options) {
                assert.equal(input.QUEUE_ETCD_PASSWORD, 'private');
                assert.equal(input.CONTROL_NODE_ID, undefined);
                broker = options;
                return { stop() { stopped.push('queues'); } };
            },
            scheduler(input) {
                assert.equal(input.QUEUE_ETCD_PASSWORD, undefined);
                return ({ schedule }) => {
                    run = schedule(async () => { return 4; });
                    return { stop() { stopped.push('scheduler'); } };
                };
            }
        });
        await assert.rejects(broker.observe(async () => { throw new Error('offline'); })(), /offline/u);
        assert.equal(await run(), 4);
        assert.match(broker.metrics(), /module="scheduler"\} 1/u);
        assert.match(broker.metrics(), /module="queues"\} 0/u);
        await broker.observe(async () => { return true; })();
        assert.match(broker.metrics(), /module="queues"\} 1/u);
        await Promise.all([host.stop(), host.stop()]);
        assert.deepEqual(stopped, ['queues', 'scheduler']);
    });
    it('supports a queue-only node without scheduler credentials', async () => {
        const host = await edgeController({ CONTROL_NODE_ID: 'alpha', EDGE_SCHEDULER_ENABLED: 'false' }, settings, {
            queues(input, options) {
                assert.doesNotMatch(options.metrics(), /scheduler/u);
                return { stop() { return true; } };
            }
        });
        await host.stop();
    });
    it('rejects ambiguous ownership before starting either loop', async () => {
        await Promise.all([{ CONTROL_NODE_ID: 'beta' }, { EDGE_SCHEDULER_ENABLED: '' }, { RABBITMQ_MANAGEMENT: 'url' }, { CONTROL_CLASSIFY_APPLY: 'unknown' }].map(async (patch) => {
            await assert.rejects(edgeController({ ...env, ...patch }, settings, {}), /mismatch|scheduler mode/u);
        }));
    });
    it('closes the broker listener if the scheduler cannot start', async () => {
        let closed = false;
        await assert.rejects(edgeController(env, settings, {
            queues() { return { stop() { closed = true; } }; },
            scheduler() { return () => { throw new Error('invalid port'); }; }
        }), /invalid port/u);
        assert.ok(closed);
    });
});
