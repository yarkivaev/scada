import assert from 'node:assert/strict';
import { topologyConfiguration } from '../../../src/application/control/autonomousTopology.js';
import { planTopology, topologyDigest } from '../../../src/application/control/topologyLifecycle.js';

const topology = (overrides = {}) => {return { exchanges: [], queues: [], bindings: [], parameters: [], policies: [], ...overrides }};
const queues = (name, ready = 0) => {return { name, type: 'classic', durable: true, auto_delete: false,
    arguments: {}, messages_ready: ready, messages_unacknowledged: 0, consumers: 0 }};
const queue = 'fixture.stale';
const link = { source: 'fixture.events', destination: queue, destination_type: 'queue',
    routing_key: '#', properties_key: '%23', arguments: {} };
const replacement = { ...link, destination: 'fixture.active' };
const retire = { queue, archive: 'fixture.archive', replacements: [replacement] };

describe('autonomous broker topology planning', () => {
    it('retires only the witnessed revision of an explicitly retired federation upstream', () => {
        const item = { name: 'telemetry-fixture', component: 'federation-upstream', value: { 'max-hops': 1 } };
        const runtime = topology({ parameters: [item] });
        const rule = { component: item.component, name: item.name, digest: topologyDigest(item) };
        const guards = { parameterRetirements: [rule] };
        assert.equal(planTopology(topology(), runtime, guards).operation, null);
        const proved = { ...guards, canRetireParameter() { return true; } };
        assert.deepEqual(planTopology(topology(), runtime, proved).operation, {
            action: 'delete-parameter', resource: 'parameter', item: { component: item.component, name: item.name }, digest: rule.digest
        });
        assert.equal(planTopology(runtime, runtime, proved).operation, null);
        const changed = topology({ parameters: [{ ...item, value: { 'max-hops': 2 } }] });
        assert.equal(planTopology(topology(), changed, proved).operation, null);
    });

    it('creates exchanges and queues before binding them', () => {
        const desired = topology({ exchanges: [{ name: 'fixture.events', type: 'topic' }],
            queues: [{ name: queue }], bindings: [link] });
        assert.equal(planTopology(desired, topology()).operation.resource, 'exchange');
        assert.equal(planTopology(desired, topology({ exchanges: desired.exchanges })).operation.resource, 'queue');
        assert.equal(planTopology(desired, topology({ exchanges: desired.exchanges, queues: desired.queues })).operation.resource, 'binding');
    });

    it('leaves unknown, referenced, or active queues alone', () => {
        const live = topology({ queues: [queues(queue)] });
        assert.equal(planTopology(topology(), live).operation, null);
        assert.equal(planTopology(topology(), live, { retirements: [retire] }).operation, null);
        for (const override of [{ consumers: 1 }, { messages_unacknowledged: 1 }, { messages_ready: null }]) {
            const active = topology({ queues: [{ ...queues(queue), ...override }] });
            assert.equal(planTopology(topology(), active, { retirements: [retire], canRetire: () => {return true} }).operation, null);
        }
    });

    it('detaches only explicitly obsolete routes once the controller has fenced their retirement', () => {
        const rule = { queue, archive: 'fixture.archive', replacements: [], obsoleteBindings: [link],
            exclusiveQueueAccess: true, proofs: { access: { valid: 'access_ok', timestamp: 'access_at' } } };
        const desired = topology();
        const archive = queues(rule.archive);
        const live = topology({ queues: [queues(queue, 1), archive], bindings: [link] });
        const config = topologyConfiguration({ desired, desiredKey: '/fixture/desired', retirements: [rule] }, '/fixture/control', '/');
        assert.equal(planTopology(desired, live, config).operation, null);
        const allowed = { ...config, canRetire: () => { return true; } };
        assert.deepEqual(planTopology(desired, live, allowed).operation, { action: 'unbind', resource: 'binding', item: link });

        const drift = { ...live, bindings: [link, { ...link, routing_key: 'unexpected', properties_key: 'unexpected' }] };
        assert.equal(planTopology(desired, drift, allowed).blockers[0].blocked, 'route-unverified');
        assert.equal(planTopology(topology({ bindings: [link] }), live, allowed).blockers[0].blocked, 'route-unverified');
        assert.throws(() => {
            topologyConfiguration({ desired, desiredKey: '/fixture/desired', retirements: [{ ...rule, proofs: undefined }] }, '/fixture/control', '/');
        }, /Invalid autonomous topology retirements/u);
    });

    it('prepares a durable archive before detaching a retired route, and transfers before deleting', () => {
        const options = { retirements: [retire], canRetire: () => {return true} };
        const old = queues(queue, 42);
        const archive = queues(retire.archive);
        const desired = topology({ exchanges: [{ name: link.source }], bindings: [replacement] });
        const active = topology({ exchanges: desired.exchanges, queues: [old], bindings: [link, replacement] });
        assert.deepEqual(planTopology(desired, active, options).operation,
            { action: 'put', resource: 'queue', item: { name: retire.archive, durable: true, auto_delete: false, arguments: {} } });
        active.queues.push(archive);
        assert.equal(planTopology(desired, active, options).operation.action, 'unbind');
        active.bindings = [replacement];
        assert.equal(planTopology(desired, active, options).operation.action, 'archive');
        old.messages_ready = 0;
        assert.deepEqual(planTopology(desired, active, options).operation, { action: 'delete-empty', resource: 'queue', name: queue });
    });
});

function memoryStore() {
    let revision = '0';
    let state = {};
    let witness = '1';
    const audit = [];
    return {
        audit,
        changeWitness() { witness = '2'; },
        async read() { return { revision, state }; },
        async witness() { return { '/fixture/active': witness }; },
        async guard(expected, evidence) { return revision === expected && witness === evidence['/fixture/active']; },
        async commit(expected, next, event, evidence) {
            if (revision !== expected || (evidence && witness !== evidence['/fixture/active'])) { return false; }
            revision = String(Number(revision) + 1);
            state = next;
            audit.push(event.event);
            return true;
        }
    };
}

describe('autonomous topology dispatch', () => {
    it('commits a single mutation when two replicas race and stops dispatch after a revision change', async () => {
        const { default: autonomousTopology } = await import('../../../src/application/control/autonomousTopology.js');
        const store = memoryStore();
        let calls = 0;
        let writes = 0;
        const config = { desired: topology({ queues: [queues(queue)] }), desiredKey: '/fixture/active', retirements: [] };
        const adapter = {
            async inventory() { return topology(); },
            async apply(_operation, guard) {
                calls += 1;
                store.changeWitness();
                if (!await guard()) { return false; }
                writes += 1;
                return true;
            }
        };
        const options = { config, store, revisionKeys: [], adapter, allowWrites: true, clock: Date.now };
        await Promise.all([autonomousTopology(options).tick(), autonomousTopology(options).tick()]);
        assert.equal(calls, 1);
        assert.equal(writes, 0);
        assert.deepEqual(store.audit, ['topology:dispatching', 'topology:stale']);
    });

    it('does not repeat a broker mutation with an unknown outcome', async () => {
        const { default: autonomousTopology } = await import('../../../src/application/control/autonomousTopology.js');
        const store = memoryStore();
        const config = { desired: topology({ queues: [queues(queue)] }), desiredKey: '/fixture/active', retirements: [] };
        const adapter = {
            async inventory() { return topology(); },
            async apply() { throw new Error('lost broker response'); }
        };
        const options = { config, store, revisionKeys: [], adapter, allowWrites: true, clock: Date.now };
        await autonomousTopology(options).tick();
        await autonomousTopology(options).tick();
        assert.deepEqual(store.audit, ['topology:dispatching', 'topology:uncertain']);
    });
});

describe('restricted RabbitMQ topology inventory', () => {
    it('reads the queue and binding inventory without permission to manage broker parameters', async () => {
        const { default: topologyAccess } = await import('../../../src/infrastructure/management/rabbitmqTopologyAccess.js');
        const paths = [];
        const original = globalThis.fetch;
        globalThis.fetch = async (url) => {
            paths.push(url.pathname);
            return url.pathname.includes('/parameters/')
                ? new Response(null, { status: 401 })
                : new Response('[]');
        };
        try {
            const opts = { url: 'http://rabbit.example', vhost: '/', username: 'fixture', password: 'fixture' };
            const restricted = topologyAccess({ ...opts, inspectParameters: false });
            assert.deepEqual(await restricted.inventory(), { exchanges: [], queues: [], bindings: [], parameters: [], policies: [] });
            assert.deepEqual(paths.sort(), ['/api/bindings/%2F', '/api/exchanges/%2F', '/api/policies/%2F', '/api/queues/%2F']);
            await assert.rejects(topologyAccess(opts).inventory(), { code: 'BROKER_HTTP_401' });
        } finally { Object.defineProperty(globalThis, 'fetch', { value: original }); }
    });
});

describe('guarded broker deletion', () => {
    it('does not remove a changed federation upstream or remove one after losing quorum', async () => {
        const { default: topologyAccess } = await import('../../../src/infrastructure/management/rabbitmqTopologyAccess.js');
        const item = { name: 'telemetry-fixture', component: 'federation-upstream' };
        const expected = { ...item, value: { 'max-hops': 1 } };
        const operation = { action: 'delete-parameter', resource: 'parameter', item, digest: topologyDigest(expected) };
        const original = globalThis.fetch;
        const methods = [];
        let parameter = { ...item, value: { 'max-hops': 2 } };
        globalThis.fetch = async (url, options) => {
            assert.equal(url.pathname, '/api/parameters/federation-upstream/%2F/telemetry-fixture');
            methods.push(options.method);
            return options.method === 'GET' ? new Response(JSON.stringify(parameter)) : new Response(null, { status: 204 });
        };
        try {
            const broker = topologyAccess({ url: 'http://rabbit.example', vhost: '/', username: 'fixture', password: 'fixture' });
            assert.equal(await broker.apply(operation, async () => { return true; }), false);
            parameter = expected;
            let checks = 0;
            assert.equal(await broker.apply(operation, async () => { checks += 1; return checks === 1; }), false);
            assert.equal(await broker.apply(operation, async () => { return true; }), true);
            assert.deepEqual(methods, ['GET', 'GET', 'GET', 'DELETE']);
        } finally { Object.defineProperty(globalThis, 'fetch', { value: original }); }
    });

    it('reports no change when the final guard fails after the queue inventory', async () => {
        const { default: topologyAccess } = await import('../../../src/infrastructure/management/rabbitmqTopologyAccess.js');
        const methods = [];
        const original = globalThis.fetch;
        globalThis.fetch = async (_url, options) => {
            methods.push(options.method);
            return new Response(JSON.stringify(queues(queue)));
        };
        try {
            let checks = 0;
            const broker = topologyAccess({ url: 'http://rabbit.example', vhost: '/', username: 'fixture', password: 'fixture' });
            const applied = await broker.apply({ action: 'delete-empty', resource: 'queue', name: queue }, async () => {
                checks += 1;
                return checks === 1;
            });
            assert.equal(applied, false);
            assert.deepEqual(methods, ['GET']);
        } finally { Object.defineProperty(globalThis, 'fetch', { value: original }); }
    });
});
