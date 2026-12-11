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

    it('plans only an exact predeclared archive exchange for the selected retirement', () => {
        const archiveExchange = { name: 'fixture.archive.route', type: 'direct', durable: true, auto_delete: false,
            internal: false, arguments: {} };
        const target = queues(retire.archive);
        const binding = { source: archiveExchange.name, destination: target.name, destination_type: 'queue',
            routing_key: target.name, arguments: {} };
        const rule = { ...retire, isolated: true, exclusiveQueueAccess: true, archiveExchange: archiveExchange.name };
        const desired = topology({ exchanges: [archiveExchange], queues: [target], bindings: [replacement, binding] });
        const config = { desiredKey: '/fixture/desired', desired, retirements: [rule] };
        const options = { ...topologyConfiguration(config, '/fixture/control', '/'), canRetire() { return true; } };
        const live = { ...desired, queues: [...desired.queues, queues(queue, 3)] };
        assert.deepEqual(planTopology(desired, live, options).operation, {
            action: 'archive', resource: 'queue', name: queue, archive: target.name, archiveExchange: archiveExchange.name
        });

        const bindings = [...desired.bindings, { ...binding, destination: 'fixture.other' }];
        assert.deepEqual(planTopology(desired, { ...live, bindings }, options), {
            operation: null, blockers: [{ queue, blocked: 'archive-route-unverified' }]
        });
        const withPolicy = { ...live, exchanges: [{ ...archiveExchange, policy: 'unexpected' }] };
        assert.equal(planTopology(desired, withPolicy, options).blockers[0].blocked, 'archive-route-unverified');
        for (const unsafe of [{ bindings }, { queues: [] }, { exchanges: [{ ...archiveExchange, type: 'topic' }] }]) {
            assert.throws(() => {
                return topologyConfiguration({ ...config, desired: { ...desired, ...unsafe } }, '/fixture/control', '/');
            }, /Invalid autonomous topology retirements/u);
        }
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

const freezeProofs = Object.fromEntries(['collection', 'recalculation', 'central', 'access'].map((phase) => {
    return [phase, { valid: `${phase}_ok`, timestamp: `${phase}_at` }];
}));
const freeze = { queue, bindings: [link], proofs: freezeProofs };
const freezeConfig = { desired: topology(), desiredKey: '/fixture/desired', bindingFreezes: [freeze], retirements: [] };
const secondLink = { ...link, routing_key: 'second', properties_key: 'second' };

function frozenInventory(bindings = [link], overrides = {}) {
    return topology({ queues: [{ ...queues(queue, 42), ...overrides }], bindings });
}

describe('binding-only freeze', () => {
    it('witnesses the narrow binding allowlist without provisioning an archive or moving data', () => {
        const config = topologyConfiguration(freezeConfig, '/fixture/control', '/');
        assert.deepEqual(config.bindingFreezes, [freeze]);
        const existing = frozenInventory();
        const noProof = planTopology(config.desired, existing, config);
        assert.equal(noProof.operation, null);
        const allowed = { ...config, canFreeze: () => { return true; } };
        const ready = planTopology(config.desired, existing, allowed);
        assert.deepEqual(ready.blockers, []);
        assert.equal(ready.operation?.action, 'freeze-binding');
        assert.equal(ready.operation.resource, 'binding');
        assert.deepEqual(ready.operation.item, link);
        assert.match(ready.operation.bindingsDigest, /^[a-f0-9]{64}$/u);
        const expanded = { ...allowed, bindingFreezes: [{ ...freeze, bindings: [link, secondLink] }] };
        assert.notEqual(planTopology(config.desired, existing, expanded).operation.ruleDigest, ready.operation.ruleDigest);
        assert.equal(planTopology(config.desired, frozenInventory([]), allowed).operation, null);
        assert.equal(planTopology(config.desired, frozenInventory([], { messages_ready: 0 }), allowed).operation, null);
    });

    it('fails closed on unexpected, unresolved and redeclared bindings or queues', () => {
        const allowed = { bindingFreezes: [freeze], canFreeze: () => { return true; } };
        for (const drift of [frozenInventory([link, secondLink]), frozenInventory([{ ...link, properties_key: undefined }]),
            frozenInventory([link], { consumers: 1 }), frozenInventory([link], { messages_unacknowledged: 1 })]) {
            const result = planTopology(topology(), drift, allowed);
            assert.equal(result.operation, null);
            assert.equal(result.blockers[0].queue, queue);
        }
        const invalid = [
            { ...freezeConfig, desired: topology({ bindings: [link] }) },
            { ...freezeConfig, desired: topology({ queues: [queues(queue)] }) },
            { ...freezeConfig, retirements: [{ ...retire, isolated: true, exclusiveQueueAccess: true }] },
            { ...freezeConfig, bindingFreezes: [{ ...freeze, bindings: [link, link] }] },
            { ...freezeConfig, bindingFreezes: [{ ...freeze, bindings: [{ ...link, vhost: 'different' }] }] },
            { ...freezeConfig, bindingFreezes: [{ ...freeze, bindings: [{ ...link, source: '' }] }] },
            { ...freezeConfig, bindingFreezes: [{ ...freeze, proofs: { access: freezeProofs.access } }] },
            { ...freezeConfig, bindingFreezes: [{ ...freeze, isolated: true }] }
        ];
        for (const config of invalid) {
            assert.throws(() => { topologyConfiguration(config, '/fixture/control', '/'); }, /Invalid autonomous binding freezes/u);
        }
    });

    it('requires manual approval, refuses a stale quorum witness, and requires fresh proof after each mutation', async () => {
        const { default: autonomousTopology } = await import('../../../src/application/control/autonomousTopology.js');
        const store = memoryStore();
        const config = { ...freezeConfig, bindingFreezes: [{ ...freeze, bindings: [link, secondLink] }] };
        let current = frozenInventory([link, secondLink]);
        let proofAt = 90;
        let at = 100;
        let loseQuorum = false;
        const writes = [];
        const adapter = {
            async inventory() { return current; },
            async apply(operation, guard) {
                if (loseQuorum) { store.changeWitness(); }
                if (!await guard()) { return false; }
                writes.push(operation.action);
                current = frozenInventory(current.bindings.filter((row) => { return row.routing_key !== operation.item.routing_key; }));
                return true;
            }
        };
        const runtime = autonomousTopology({ config, store, revisionKeys: [], adapter, allowWrites: true,
            clock: () => { return at; }, async continuity() {
                return { collection: true, recalculation: true, central: true, access: true,
                    observedAt: Object.fromEntries(Object.keys(freezeProofs).map((phase) => { return [phase, proofAt]; })) };
            } });
        await runtime.tick();
        assert.deepEqual(writes, []);
        assert.equal(runtime.health().blockers[0].blocked, 'freeze-approval-required');
        const initial = await store.read();
        await store.commit(initial.revision, { mode: 'approval' }, { event: 'test:approval' });
        await runtime.tick();
        const first = (await store.read()).state.topologyPlan;
        assert.equal(first.status, 'proposed');
        assert.deepEqual(writes, []);
        await runtime.approve(first.id, 'fixture-operator');
        loseQuorum = true;
        await runtime.tick();
        assert.equal((await store.read()).state.topologyPlan.status, 'stale');
        assert.deepEqual(writes, []);
        loseQuorum = false;
        await runtime.tick();
        const revised = (await store.read()).state.topologyPlan;
        assert.notEqual(revised.id, first.id);
        await runtime.approve(revised.id, 'fixture-operator');
        await runtime.tick();
        await runtime.tick();
        assert.equal(runtime.health().blockers[0].blocked, 'route-unverified');
        assert.deepEqual(writes, ['freeze-binding']);
        proofAt = 101;
        at = 102;
        await runtime.tick();
        const next = (await store.read()).state.topologyPlan;
        assert.equal(next.status, 'proposed');
        await runtime.approve(next.id, 'fixture-operator');
        await runtime.tick();
        await runtime.tick();
        assert.deepEqual(writes, ['freeze-binding', 'freeze-binding']);
        assert.equal(current.queues[0].messages_ready, 42);
        assert.deepEqual(runtime.health().bindingFreezes, [{ queue, ready: 42, unacknowledged: 0, consumers: 0, namedBindings: 0 }]);
        // Newly routed default-exchange messages are data, never a reason to publish, ACK, or delete.
        const implicit = { ...link, source: '', routing_key: queue, properties_key: queue };
        current = frozenInventory([implicit], { messages_ready: 45 });
        await runtime.tick();
        assert.deepEqual(runtime.health().bindingFreezes, [{ queue, ready: 45, unacknowledged: 0, consumers: 0, namedBindings: 0 }]);
        assert.deepEqual(writes, ['freeze-binding', 'freeze-binding']);
    });

    it('rechecks the entire inbound set and the quorum guard before issuing only a binding DELETE', async () => {
        const { default: topologyAccess } = await import('../../../src/infrastructure/management/rabbitmqTopologyAccess.js');
        const allowed = { bindingFreezes: [freeze], canFreeze: () => { return true; } };
        const { operation } = planTopology(topology(), frozenInventory(), allowed);
        const original = globalThis.fetch;
        const calls = [];
        let bindings = [link, secondLink];
        globalThis.fetch = async (url, { method }) => {
            calls.push([method, url.pathname]);
            if (method !== 'GET') { return new Response(null, { status: 204 }); }
            return new Response(JSON.stringify(url.pathname.endsWith('/bindings') ? bindings : queues(queue, 42)));
        };
        try {
            const broker = topologyAccess({ url: 'http://rabbit.example', vhost: '/', username: 'fixture', password: 'fixture' });
            assert.equal(await broker.apply(operation, async () => { return true; }), false);
            bindings = [link];
            let checks = 0;
            assert.equal(await broker.apply(operation, async () => { checks += 1; return checks === 1; }), false);
            assert.equal(await broker.apply(operation, async () => { return true; }), true);
            assert.deepEqual(calls.filter(([method]) => { return method !== 'GET'; }), [
                ['DELETE', '/api/bindings/%2F/e/fixture.events/q/fixture.stale/%2523']
            ]);
        } finally { Object.defineProperty(globalThis, 'fetch', { value: original }); }
    });
});
