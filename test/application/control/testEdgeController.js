import { setImmediate as defer } from 'node:timers/promises';
import { assignmentProjection } from '../../../src/infrastructure/deploy/highAvailability/assignmentProjection.js';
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
        const hook = () => {};
        let run;
        const host = await edgeController(env, settings, {
            onAssignmentSnapshot: hook,
            queues(input, options) {
                assert.equal(options.onAssignmentSnapshot, undefined);
                assert.equal(input.QUEUE_ETCD_PASSWORD, 'private');
                assert.equal(input.CONTROL_NODE_ID, undefined);
                broker = options;
                return { stop() { stopped.push('queues'); } };
            },
            scheduler(input) {
                assert.equal(input.QUEUE_ETCD_PASSWORD, undefined);
                return ({ schedule, onAssignmentSnapshot }) => {
                    assert.equal(onAssignmentSnapshot, hook);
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

function encoded(text) { return Buffer.from(text).toString('base64'); }
function response(revision = '9007199254740993') {
    function row(path, value) {
        return { key: encoded(`/demo/${path}`), value: encoded(JSON.stringify(value)), mod_revision: '7' };
    }
    const kvs = [row('assignments/alpha', { generation: 4, assignments: [] }), row('reports/alpha', { nodeId: 'alpha' }),
        row('catalog', { version: 'old' }), row('leader', 'opaque'), row('other/alpha', 'unrelated')];
    return { header: { revision }, count: String(kvs.length), kvs };
}

function projection(onAssignmentSnapshot, next = response) {
    const calls = [];
    async function call(route, body) {
        calls.push({ route, body });
        return next();
    }
    const { read } = controlStore(call, '/demo/', { assignmentsOnly: true });
    const port = assignmentProjection({ call, prefix: '/demo/', read, classify: run => { return run; }, onAssignmentSnapshot });
    return { calls, port, tick: port.classify(port.read) };
}

describe('trusted assignment projection', () => {
    it('uses only the first range per classifier cycle and isolates the exact filtered view', async () => {
        const samples = [];
        const revisions = ['9007199254740993', '9007199254740994'];
        const { calls, port } = projection(sample => { samples.push(sample); }, () => { return response(revisions.shift()); });
        const start = Date.now();
        const tick = port.classify(async () => {
            const first = await port.read();
            await port.read();
            return first;
        });
        const view = await tick();
        const expected = structuredClone({ assignments: view.assignments, reports: view.reports });
        view.reports[0].nodeId = 'later';
        assert.equal(samples.length, 0);
        await defer();
        assert.deepEqual(calls, Array(2).fill({ route: '/v3/kv/range',
            body: { key: encoded('/demo/'), range_end: encoded('/demo0') } }));
        assert.equal(samples.length, 1);
        const [sample] = samples;
        assert(start <= sample.startedAt && sample.startedAt <= sample.at && sample.at <= Date.now());
        assert.deepEqual(sample, { revision: '9007199254740993', at: sample.at, startedAt: sample.startedAt,
            view: expected });
        sample.view.assignments.alpha.generation = 8;
        assert.equal(view.assignments.alpha.generation, 4);
        await port.stop();
    });

    it('skips invalid metadata without rejecting normal reconciliation or retrying', async () => {
        const delivered = [];
        const edits = [
            result => { delete result.header; },
            result => { result.header.revision = 123; },
            result => { result.more = true; },
            result => { result.count = '4'; },
            result => { result.kvs[1].mod_revision = '9007199254740994'; },
            result => { result.kvs[1].key = encoded('/demo/reports/beta'); },
            result => { result.kvs[1].key = encoded('/else/reports/alpha'); },
            result => { result.kvs[1] = result.kvs[0]; }
        ];
        await Promise.all(edits.map(async edit => {
            const result = response();
            edit(result);
            const { calls, tick, port } = projection(sample => { delivered.push(sample); }, () => { return result; });
            assert.equal((await tick()).assignments.alpha.generation, 4);
            await defer();
            await port.stop();
            assert.equal(calls.length, 1);
        }));
        assert.deepEqual(delivered, []);
    });

    it('drops busy samples, contains callback failures and drains an active callback on stop', async () => {
        let count = 0;
        let finish;
        const { calls, tick, port } = projection(() => {
            count += 1;
            if (count === 1) { throw new Error('optional consumer unavailable'); }
            return new Promise(resolve => { finish = resolve; });
        });
        await tick();
        await defer();
        await tick();
        await defer();
        await tick();
        assert.equal(count, 2);
        assert.equal(calls.length, 3);
        const closing = port.stop();
        assert(closing instanceof Promise);
        finish();
        await closing;
        await tick();
        await defer();
        assert.equal(count, 2);
    });

    it('leaves the default reader intact and detaches before queued delivery', async () => {
        const disabled = projection();
        assert.equal(disabled.port.stop, undefined);
        await disabled.tick();
        assert.equal(disabled.calls.length, 1);
        let invoked = false;
        const { tick, port } = projection(() => { invoked = true; });
        await tick();
        await port.stop();
        assert.equal(invoked, false);
    });
});
