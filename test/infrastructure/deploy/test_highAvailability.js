import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { brokerOwnership, classifierFederation, compileClassifierRules, federationOwnership, reconciliationBundle, shovelsFor } from '../../../src/infrastructure/deploy/highAvailability/index.js';
import { reconcileRabbitmqFederation } from '../../../src/infrastructure/messaging/rabbitmq/reconcile.js';
import { reconcileBrokerThroughController } from '../../../src/infrastructure/deploy/highAvailability/reconcileBrokerThroughController.js';

const rules = {
    brokerPruning: { sourcePrefix: 'factory.', outboxPattern: '^factory\\..+\\.outbox$', shovelSuffix: '-to-archive' },
    groups: [{ id: 'mix', preference: ['alpha', 'beta'], keys: ['temperature.#'] }],
    mesh: {
        originCopies: ['beta'], exchange: 'telemetry', meshExchange: 'telemetry.mesh', sharedQueue: 'calculations',
        groupQueuePrefix: 'calc.', upstreamPrefix: 'mirror-', policy: 'mirror'
    }
};

describe('declarative high-availability reconciliation', function() {
    it('expands one writer and one watermark endpoint across its declared nodes', function() {
        const { local, watermarkUrls } = compileClassifierRules({
            ...rules,
            workloads: [{ name: 'mix-writer', groups: ['mix'], nodes: ['alpha', 'beta'] }],
            watermarks: [{ url: 'http://fixture.invalid/watermark', nodes: ['alpha', 'beta'] }]
        });
        assert.deepEqual(local, { alpha: { mix: [{ name: 'mix-writer' }] }, beta: { mix: [{ name: 'mix-writer' }] } });
        assert.deepEqual(watermarkUrls, { alpha: 'http://fixture.invalid/watermark', beta: 'http://fixture.invalid/watermark' });
    });

    it('uses configured exchanges, policy, origins and routes', function() {
        const results = classifierFederation('beta', { alpha: 'amqp://alpha', beta: 'amqp://beta' }, rules);
        assert.equal(results.policies[0].pattern, '^telemetry\\.mesh$');
        assert.equal(results.parameters[0].name, 'mirror-alpha');
        assert.deepEqual(results.bindings.map(({ source, destination }) => { return [source, destination]; }), [
            ['telemetry', 'telemetry.mesh'], ['telemetry.mesh', 'calculations'], ['telemetry.mesh', 'calc.mix']
        ]);
        assert.equal(federationOwnership(rules).ownsPolicy({ name: 'mirror' }), true);
    });

    it('leaves delegated federation links alone while retaining other peer routing', function() {
        const settings = { ...rules, mesh: { ...rules.mesh, delegatedUpstreams: { beta: ['alpha'] } } };
        const peers = { alpha: 'amqp://alpha', beta: 'amqp://beta', gamma: 'amqp://gamma' };
        const beta = classifierFederation('beta', peers, settings);
        assert.deepEqual(beta.parameters.map(({ name }) => { return name; }), ['mirror-gamma']);
        assert.deepEqual(beta.policies, classifierFederation('beta', peers, rules).policies);
        assert.deepEqual(classifierFederation('beta', { alpha: peers.alpha, beta: peers.beta }, settings).policies, []);
        assert.deepEqual(beta.bindings, classifierFederation('beta', peers, rules).bindings);
        const alpha = classifierFederation('alpha', peers, settings);
        assert.deepEqual(alpha.parameters.map(({ name }) => { return name; }), ['mirror-beta', 'mirror-gamma']);
        const ownership = federationOwnership(settings, 'beta');
        assert.equal(ownership.ownsUpstream({ name: 'mirror-alpha' }), false);
        assert.equal(ownership.ownsUpstream({ name: 'mirror-gamma' }), true);
        assert.equal(ownership.ownsPolicy({ name: 'mirror' }), false);
        assert.equal(federationOwnership(settings, 'gamma').ownsUpstream({ name: 'mirror-alpha' }), true);
        assert.equal(federationOwnership(settings).ownsUpstream({ name: 'mirror-alpha' }), false);
    });

    it('retains the delegation when broker reconciliation is dispatched to the deployment controller', function() {
        const configured = { ...rules, mesh: { ...rules.mesh, delegatedUpstreams: { beta: ['alpha'] } } };
        const plan = { context: 'beta', namespace: 'factory', values: { prefix: 'plant', rabbitmq: { definitions: { queues: [] } } } };
        reconcileBrokerThroughController(plan, { vhost: '/' }, configured, (_node, _args, { input }) => {
            const req = JSON.parse(input);
            const owns = brokerOwnership(req.desired, req.rules, req.pruneShovels, req.context);
            assert.equal(owns.ownsUpstream({ name: 'mirror-alpha' }), false);
            assert.equal(owns.ownsUpstream({ name: 'mirror-gamma' }), true);
            assert.equal(owns.ownsPolicy({ name: 'mirror' }), false);
        });
    });

    it('never writes a delegated upstream even when a stale plan still declares it', async function() {
        const settings = { ...rules, mesh: { ...rules.mesh, delegatedUpstreams: { beta: ['alpha'] } } };
        const stale = classifierFederation('beta', { alpha: 'amqp://alpha', beta: 'amqp://beta' }, rules);
        const writes = [];
        const fetch = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
        Object.defineProperty(globalThis, 'fetch', { ...fetch, async value(url, { method }) {
            if (method !== 'GET') { writes.push([method, new URL(url).pathname]); }
            return Response.json([]);
        } });
        try {
            await reconcileRabbitmqFederation(stale, { vhost: '/', base: 'http://broker.invalid', username: 'fixture',
                password: 'fixture', ...federationOwnership(settings, 'beta') });
        } finally { Object.defineProperty(globalThis, 'fetch', fetch); }
        assert.ok(writes.every(([, path]) => { return !path.endsWith('/mirror-alpha'); }));
    });

    it('captures the queue on the declared home and arms a pending holder', function() {
        const record = { mix: { active: 'alpha', pending: 'beta' } };
        const [shovel] = shovelsFor(record, { alpha: 'amqp://alpha', beta: 'amqp://beta' }, 'amqp://cloud', rules);
        assert.equal(shovel.value['src-queue'], 'calc.mix');
        assert.equal(new URL(shovel.value['dest-uri']).host, 'beta');
    });

    it('keeps the shared mesh but declares dedicated queues only on eligible nodes when configured', function() {
        const peers = { alpha: 'amqp://alpha', beta: 'amqp://beta', gamma: 'amqp://gamma' };
        const settings = {
            ...rules,
            groups: [
                { id: 'mix', home: 'alpha', preference: ['alpha'], stores: ['alpha', 'beta'], keys: ['temperature.#'] },
                { id: 'line', home: 'beta', preference: ['beta', 'gamma'], keys: ['weight.#'] }
            ],
            mesh: { ...rules.mesh, groupQueuePlacement: 'eligible' }
        };
        for (const [node, expected] of [['alpha', 'calc.mix'], ['beta', 'calc.line'], ['gamma', 'calc.line']]) {
            const topology = classifierFederation(node, peers, settings);
            assert.deepEqual(topology.queues.map(({ name }) => { return name; }), ['calculations', expected]);
            assert.deepEqual(topology.bindings.filter(({ destination }) => { return destination.startsWith('calc.'); })
                .map(({ destination }) => { return destination; }), [expected]);
            assert.deepEqual(topology.bindings.filter(({ destination }) => { return destination === 'calculations'; })
                .map(({ routing_key }) => { return routing_key; }), ['temperature.#', 'weight.#']);
            assert.equal(topology.parameters.length, 2);
        }
    });

    it('rejects an eligible-only queue configuration with no queue at the shovel source', function() {
        assert.throws(() => {
            compileClassifierRules({
                ...rules,
                groups: [{ ...rules.groups[0], home: 'gamma' }],
                mesh: { ...rules.mesh, groupQueuePlacement: 'eligible' }
            });
        }, /home .* eligible/u);
    });

    it('keeps exchange routing on a legacy MQTT node without declaring unused AMQP queues', function() {
        const settings = compileClassifierRules({
            ...rules,
            groups: [{ ...rules.groups[0], preference: ['alpha'] }],
            mesh: { ...rules.mesh, groupQueuePlacement: 'eligible', exchangeOnlyNodes: ['alpha'] }
        });
        const peers = { alpha: 'amqp://alpha', beta: 'amqp://beta' };
        const home = classifierFederation('alpha', peers, settings);
        const peer = classifierFederation('beta', peers, settings);
        assert.deepEqual(home.queues, []);
        assert.deepEqual(home.bindings.map(({ source, destination, routing_key }) => { return [source, destination, routing_key]; }),
            [['telemetry', 'telemetry.mesh', 'temperature.#']]);
        assert.equal(home.parameters[0].name, 'mirror-beta');
        assert.deepEqual(peer.queues.map(({ name }) => { return name; }), ['calculations']);
    });

    it('rejects an exchange-only node that an AMQP classification shovel could target', function() {
        assert.throws(() => {
            compileClassifierRules({
                ...rules,
                mesh: { ...rules.mesh, groupQueuePlacement: 'eligible', exchangeOnlyNodes: ['beta'] }
            });
        }, /exchange-only.*shovel/iu);
    });

    it('rejects a stale persisted shovel owner with no queue under the active placement', function() {
        const settings = compileClassifierRules({
            ...rules,
            mesh: { ...rules.mesh, groupQueuePlacement: 'eligible' }
        });
        const brokers = { alpha: 'amqp://alpha', beta: 'amqp://beta', gamma: 'amqp://gamma' };
        assert.throws(() => {
            shovelsFor({ mix: { active: 'alpha', pending: 'gamma' } }, brokers, 'amqp://cloud', settings);
        }, /shovel.*queue/iu);
        assert.equal(shovelsFor({ mix: { active: 'alpha', pending: 'beta' } }, brokers, 'amqp://cloud', settings).length, 1);
    });

    it('rejects a group without routing keys that could require a classification shovel', function() {
        for (const placement of [{ groupQueuePlacement: 'eligible' }, { exchangeOnlyNodes: ['gamma'] }]) {
            assert.throws(() => {
                compileClassifierRules({
                    ...rules,
                    groups: [{ ...rules.groups[0], keys: [] }],
                    mesh: { ...rules.mesh, ...placement }
                });
            }, /routing keys.*shovel/u);
        }
    });

    it('prunes only configured queue bindings and shovels', function() {
        const owns = brokerOwnership({ queues: [{ name: 'factory.live' }] }, rules, ['old-transfer']);
        assert.equal(owns.ownsBinding({ source: 'factory.mesh', destination_type: 'queue', destination: 'factory.live' }), true);
        assert.equal(owns.ownsBinding({ source: 'factory.mesh', destination_type: 'queue', destination: 'factory.old.outbox' }), true);
        assert.equal(owns.ownsBinding({ source: 'foreign', destination_type: 'queue', destination: 'factory.live' }), false);
        assert.equal(owns.ownsShovel({ name: 'old-transfer', value: { 'src-queue': 'factory.live' } }), true);
        assert.equal(owns.ownsShovel({ name: 'new-to-archive', value: { 'src-queue': 'foreign' } }), false);
    });

    it('loads the mounted entrypoint without an installed SCADA package', function() {
        const { files } = reconciliationBundle(rules, { apply: true, catalogSecret: 'fixture' });
        assert.deepEqual(JSON.parse(files['rules.json']), rules);
        const mount = mkdtempSync(join(tmpdir(), 'controller-mount-'));
        try {
            writeFileSync(join(mount, 'package.json'), '{"type":"module"}');
            for (const [name, body] of Object.entries(files)) {
                assert.ok(/^[\w.-]+$/u.test(name), `${name} is not a flat ConfigMap key`);
                writeFileSync(join(mount, name), body);
            }
            const entry = pathToFileURL(join(mount, 'catalogReconciler.js'));
            execFileSync(process.execPath, ['--input-type=module', '-'], {
                input: `import ${JSON.stringify(entry.href)}`, env: { ...process.env, NODE_OPTIONS: '' }, stdio: 'pipe'
            });
        } finally {
            rmSync(mount, { recursive: true, force: true });
        }
    });
});
