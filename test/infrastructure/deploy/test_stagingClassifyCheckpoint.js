import assert from 'node:assert/strict';
import { cycle } from '../../../src/infrastructure/deploy/highAvailability/classifyLoop.js';
import { holdersFrom, shovelsFor } from '../../../src/infrastructure/deploy/highAvailability/classifyShovels.js';

const primary = 'edge-icht-2-rehearsal';
const standby = 'edge-icht-2-standby-rehearsal';
const namespace = 'scada-icht2-rehearsal';
const deployment = 'icht2-supervisor-rehearsal';
const targetId = 'icht2/rehearsal/checkpoint';
const image = `fixture.invalid/supervisor@sha256:${'a'.repeat(64)}`;
const rules = {
    namespace, checkpointRehearsal: { targetId, image },
    groups: [{ id: 'icht2', preference: [primary, standby] }],
    local: { [primary]: { icht2: [{ name: deployment }] }, [standby]: { icht2: [{ name: deployment }] } }
};

function body({ replicas = 0, generation = '0', env = [] } = {}) {
    return {
        metadata: { namespace, name: deployment, generation: 8 },
        spec: { replicas, template: { spec: { containers: [{ image, env: [
            { name: 'SCADA_BROKER_CHECKPOINT_URL', value: 'http://edge-site:8081' },
            { name: 'SCADA_BROKER_CHECKPOINT_TOKEN', valueFrom: { secretKeyRef: { name: 'worker', key: 'token' } } },
            { name: 'SCADA_BROKER_CHECKPOINT_TARGET', value: targetId },
            { name: 'SCADA_BROKER_CHECKPOINT_GENERATION', value: generation },
            { name: 'SUPERVISOR_SEGMENT_COMMAND_DESTINATION', value: '/amq/queue/icht2-supervisor-rehearsal' }, ...env
        ] }] } } },
        status: { observedGeneration: 8, replicas }
    };
}

function classifyFixture() {
    const patches = [];
    const view = { assignments: {}, revisions: {}, reports: [] };
    let revision = 0;
    const key = 'classify-record';
    function write(id, value) {
        view.assignments[id] = value;
        revision += 1;
        view.revisions[`assignments/${id}`] = String(revision);
    }
    return {
        patches,
        reports(nodes) { view.reports = nodes.map(nodeId => { return { nodeId, receivedAt: Date.now() }; }); },
        acknowledge(generation) { write(`classify-ready~${primary}~icht2`, { pending: primary, generation }); },
        move(record) { write(key, record); },
        context: {
            env: { CONTROL_NODE_ID: standby, CONTROL_CLASSIFY_APPLY: 'true' },
            rules, local: rules.local[standby], namespace, prefix: '/staging',
            async read() { return structuredClone(view); },
            async call(path, request) {
                assert.equal(path, '/v3/kv/txn');
                const record = JSON.parse(Buffer.from(request.success[0].request_put.value, 'base64').toString());
                write(key, record);
                return { succeeded: true };
            },
            async patch(step) { patches.push(step); }
        }
    };
}

describe('IChT-2 staging checkpoint ownership', () => {
    let configure;
    let stageChoice;
    let stageSteps;
    let stageOperation;
    let stagePrepared;
    before(async () => {
        ({ configure, stageChoice, stageSteps, stageOperation, stagePrepared } =
            await import('../../../src/infrastructure/deploy/highAvailability/stagingClassifyCheckpoint.js'));
    });

    it('prepares only the dedicated staged group and advances generation on active host changes', () => {
        const plan = configure(rules);
        const first = stageChoice(plan, {}, { active: primary, pending: null });
        assert.deepEqual(first, { active: primary, pending: null, generation: 1, checkpointStore: 'edge-etcd' });
        const warming = stageChoice(plan, first, { active: primary, pending: standby });
        assert.equal(warming.generation, 1);
        assert.equal(holdersFrom({ icht2: warming })['classify/icht2'], primary);
        assert.equal(stageSteps(plan, standby, warming).replicas, 0);
        const moved = stageChoice(plan, warming, { active: standby, pending: null });
        assert.equal(moved.generation, 2);
        assert.equal(stageSteps(plan, primary, moved).replicas, 0);
        assert.equal(stageSteps(plan, standby, moved).generation, 2);
        assert.equal(holdersFrom({ icht2: moved })['classify/icht2'], standby);
        assert.deepEqual(shovelsFor({ icht2: moved }, {}, 'amqp://isolated', rules), []);
        assert.equal(stageChoice(plan, moved, { active: primary, pending: null }).generation, 3);
    });

    it('installs generation before scaling up and scales down stale replicas before changing generation', () => {
        const plan = configure(rules);
        const live = stageChoice(plan, {}, { active: primary, pending: null });
        const running = stageSteps(plan, primary, live);
        assert.deepEqual(stageOperation(body(), running), {
            op: 'replace', path: '/spec/template/spec/containers/0/env/3/value', value: '1'
        });
        assert.deepEqual(stageOperation(body({ generation: '1' }), running), {
            op: 'replace', path: '/spec/replicas', value: 1
        });
        assert.deepEqual(stageOperation(body({ replicas: 1 }), running), {
            op: 'replace', path: '/spec/replicas', value: 0
        });
        assert.equal(stageOperation(body({ replicas: 1, generation: '2' }), running), null);
        assert.equal(stagePrepared(body(), stageSteps(plan, standby, live)), true);
    });

    it('updates the generic stream processor environment and refuses two generation controls', () => {
        const plan = configure(rules);
        const step = stageSteps(plan, primary, stageChoice(plan, {}, { active: primary }));
        const declaration = body();
        const container = declaration.spec.template.spec.containers[0];
        for (const row of container.env) {
            row.name = row.name.replace(/^SCADA_BROKER_CHECKPOINT_/u, 'SCADA_STREAM_PROCESSOR_CHECKPOINT_')
                .replace('SUPERVISOR_SEGMENT_COMMAND_DESTINATION', 'SCADA_STREAM_PROCESSOR_COMMAND_DESTINATION');
        }
        assert.deepEqual(stageOperation(declaration, step), {
            op: 'replace', path: '/spec/template/spec/containers/0/env/3/value', value: '1'
        });
        container.env.push({ name: 'SCADA_BROKER_CHECKPOINT_GENERATION', value: '0' });
        assert.throws(() => { stageOperation(declaration, step); }, /generation/u);
    });

    it('rejects production placement, unpinned images and PostgreSQL lease configuration', () => {
        assert.equal(configure({ namespace: 'production' }), null);
        assert.throws(() => { configure({ ...rules, namespace: 'scada-edge' }); }, /rehearsal namespace/u);
        assert.throws(() => { configure({ ...rules, checkpointRehearsal: { targetId, image: 'supervisor:2.0.155' } }); }, /digest/u);
        const plan = configure(rules);
        const step = stageSteps(plan, standby, stageChoice(plan, {}, { active: primary }));
        assert.throws(() => { stageOperation(body({ env: [{ name: 'SUPERVISOR_LEASE_URL_HELD' }] }), step); }, /PostgreSQL/u);
        assert.throws(() => { stageOperation(body({ env: [{ name: 'SUPERVISOR_LOCAL_HISTORY' }] }), step); }, /PostgreSQL/u);
    });
    it('publishes and applies only the fresh generation and accepts matching readiness on failback', async () => {
        const state = classifyFixture();
        const box = {};
        await cycle(box, state.context);
        assert.equal(box.record.icht2.active, primary);
        assert.equal(state.patches.at(-1).replicas, 0);
        state.reports([standby]);
        await cycle(box, state.context);
        assert.equal(box.record.icht2.generation, 2);
        assert.equal(state.patches.at(-1).replicas, 1);
        state.reports([primary, standby]);
        await cycle(box, state.context);
        assert.equal(box.record.icht2.pending, primary);
        state.acknowledge(1);
        await cycle(box, state.context);
        assert.equal(box.record.icht2.active, standby);
        state.acknowledge(2);
        await cycle(box, state.context);
        assert.equal(box.record.icht2.active, primary);
        assert.equal(box.record.icht2.generation, 3);
        assert.equal(state.patches.at(-1).replicas, 0);
    });

    it('keeps the original checkpoint assignment when only an ineligible node reports during an outage', async () => {
        const state = classifyFixture();
        const pinned = { ...rules, groups: [{ id: 'icht2', preference: [primary] }], local: { [primary]: rules.local[primary] } };
        const watcher = { ...state.context, rules: pinned, local: {} };
        const home = { ...watcher, env: { ...watcher.env, CONTROL_NODE_ID: primary }, local: pinned.local[primary] };
        const box = {};
        state.reports([primary, standby]);
        await cycle(box, home);
        const assignment = box.record.icht2;
        assert.deepEqual(assignment, { active: primary, pending: null, generation: 1, checkpointStore: 'edge-etcd' });
        assert.equal(state.patches.at(-1).replicas, 1);
        state.patches.length = 0;
        state.reports([standby]);
        await cycle(box, watcher);
        assert.deepEqual(box.record.icht2, assignment);
        assert.deepEqual(state.patches, []);
        state.reports([primary, standby]);
        await cycle(box, home);
        assert.deepEqual(box.record.icht2, assignment);
        assert.equal(state.patches.at(-1).name, deployment);
        assert.equal(state.patches.at(-1).replicas, 1);
        assert.throws(() => { configure({ ...pinned, local: rules.local }); }, /rehearsal nodes/u);
        assert.throws(() => { configure({ ...pinned, groups: [{ id: 'icht2', preference: [standby] }] }); }, /rehearsal nodes/u);
    });

    it('skips a Kubernetes patch when the active assignment changed during broker reconciliation', async () => {
        const state = classifyFixture();
        state.reports([standby]);
        await cycle({}, {
            ...state.context,
            async federate(record) {
                state.move({ icht2: { ...record.icht2, active: primary, generation: 2 } });
            }
        });
        assert.deepEqual(state.patches, []);
    });

});
