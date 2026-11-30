import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import compileNamedControlCatalog from '../../src/application/deploy/compileNamedControlCatalog.js';
import normalizeControlPlane, { bindControlInstallation } from '../../src/application/deploy/normalizeControlPlane.js';
import projectCollectionRoutes from '../../src/application/deploy/projectCollectionRoutes.js';
import readDeploymentDocument from '../../src/application/deploy/readDeploymentDocument.js';
import { resolveCollection } from '../../src/application/deploy/namedCollection.js';

function fixture() {
    return {
        sources: { gateway: { address: 'modbus://192.0.2.10:502' } },
        streams: { meter: { source: 'gateway', query: { unit: 2 }, path: 'works/meter', mapping: 'meter' } },
        mappings: { meter: { current: 4 } },
        delivery: { meter: { to: 'archive' } },
        servers: [{ id: 'cell-a' }, { id: 'cell-b', api: [{ id: 'bus', url: 'amqp://192.0.2.20:5672' }] }, { id: 'archive' }],
        externalPublications: { 'cell-b': { bus: [{ name: 'works/*', contract: 'measurement' }] } },
        objectOwners: { 'works/meter': 'cell-a' },
        controlPlane: {
            readers: { meter: { copies: 2, eligible: ['cell-a', 'cell-b'] } },
            deployment: { agentProfiles: { wide: { queueMaxRecords: 20 } }, nodeTlsSecretTemplate: '{{node}}-cert' },
            nodes: [{ id: 'cell-a', agentProfile: 'wide' }, { id: 'cell-b' }]
        }
    };
}

describe('named deployment collection', () => {
    it('loads disjoint fragments relative to the root deployment and rejects collisions', () => {
        const directory = mkdtempSync(join(tmpdir(), 'scada-document-'));
        const root = join(directory, 'plant.yaml');
        const fragment = join(directory, 'runtime.yaml');
        try {
            writeFileSync(root, 'controlPlane:\n  readers: {}\n  fragments:\n    - runtime.yaml\n');
            writeFileSync(fragment, 'controlPlane:\n  deployment:\n    namespace: works\n');
            assert.deepEqual(readDeploymentDocument(root).controlPlane, { readers: {}, deployment: { namespace: 'works' } });
            writeFileSync(fragment, 'controlPlane:\n  readers: {}\n');
            assert.throws(() => { return readDeploymentDocument(root); }, /Duplicate control plane key readers/u);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('keeps physical reading on control nodes and publishes independent delivery routes', () => {
        const document = fixture();
        const { readers: [{ streams: [stream] }] } = resolveCollection(document);
        assert.equal(stream.from, 'modbus://192.0.2.10:502?unit=2');
        assert.deepEqual(stream.resolvedMapping, { current: 4 });
        const { servers: [owner, alternate, archive] } = projectCollectionRoutes(document);
        assert.deepEqual(owner.fan_in, [{ from: stream.from, name: stream.path, mapping: 'meter' }]);
        assert.deepEqual(alternate.fan_in, []);
        assert.deepEqual(archive.fan_in, [
            { from: 'cell-a', name: stream.path }, { from: 'cell-b', name: stream.path, api: 'bus' }
        ]);
        assert.deepEqual(owner.objects, [stream.path]);
        assert.equal(document.servers[0].fan_in, undefined);
    });

    it('keeps owner API routes while deriving missing broker service addresses', () => {
        const document = fixture();
        document.servers[0].api = [{ id: 'state', url: 'https://192.0.2.10:8080' }];
        Object.assign(document.controlPlane.deployment, { addressApi: 'state', brokerApi: 'bus' });
        document.controlPlane.brokerService = { nodePort: 30672 };
        const { servers: [owner, , archive] } = projectCollectionRoutes(document);
        assert.deepEqual(owner.api[1], { id: 'bus', url: 'amqp://192.0.2.10:30672' });
        assert.deepEqual(archive.fan_in.map(({ api }) => { return api; }), ['state', 'bus']);
    });

    it('compiles the same assignment catalog regardless of the node that renders it', () => {
        const document = fixture();
        const config = normalizeControlPlane(document.controlPlane);
        assert.equal(config.nodes[0].capacity, 100);
        assert.equal(config.nodes[0].clientTlsSecret, 'cell-a-cert');
        assert.deepEqual(config.nodes[0].agent, { queueMaxRecords: 20 });
        const ports = {
            readerTasks({ id }) { return [{ taskId: id, specVersion: 1, spec: { adapter: 'fictional-reader' } }]; },
            localTasks({ id }) { return [{ taskId: `local-${id}`, specVersion: 1, spec: { adapter: 'fictional-sink' } }]; }
        };
        const catalog = compileNamedControlCatalog(document, config, ports);
        assert.deepEqual(compileNamedControlCatalog(document, config, ports), catalog);
        assert.match(catalog.version, /^1:[a-f0-9]{64}$/u);
        assert.equal(catalog.controlEpoch, 'initial');
        assert.deepEqual(catalog.tasks.map(({ taskId, copies, eligibleNodes, pinnedNode }) => {
            return [taskId, copies, eligibleNodes, pinnedNode];
        }), [
            ['meter', 2, ['cell-a', 'cell-b'], undefined],
            ['local-cell-a', 1, ['cell-a'], 'cell-a'],
            ['local-cell-b', 1, ['cell-b'], 'cell-b']
        ]);
    });

    it('rejects a reader on an archive and competing reader declarations', () => {
        const document = fixture();
        document.controlPlane.readers.meter.eligible.push('archive');
        assert.throws(() => { return resolveCollection(document); }, /eligible nodes/u);
        document.controlPlane.readers.meter.eligible.pop();
        document.controlPlane.readers.other = { streams: ['meter'], eligible: ['cell-a'] };
        assert.throws(() => { return resolveCollection(document); }, /more than one reader/u);
    });

    it('combines delivery groups from files without turning them into a map', () => {
        const directory = mkdtempSync(join(tmpdir(), 'scada-delivery-'));
        try {
            const root = join(directory, 'plant.yaml');
            writeFileSync(root, 'include:\n  - delivery.yaml\ndelivery:\n  - streams:\n      - second\n    to: cell-b\n');
            writeFileSync(join(directory, 'delivery.yaml'), 'delivery:\n  - streams:\n      - first\n    to: cell-a\n');
            assert.deepEqual(readDeploymentDocument(root).delivery, [
                { streams: ['first'], to: 'cell-a' }, { streams: ['second'], to: 'cell-b' }
            ]);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('resolves scoped readers and grouped delivery without looking up secrets or polling push sources', () => {
        const document = fixture();
        delete document.objectOwners;
        document.namespace = [{ id: 'works', nodes: [{ id: 'meter' }] }];
        document.controlPlane.localState = { placements: { 'cell-a': ['meter'] } };
        document.sources.samples = { address: { $secret: 'SAMPLES_URL' } };
        document.sources.console = { mode: 'push', api: 'state' };
        document.streams.samples = { source: 'samples', path: 'works/meter' };
        document.streams.decisions = { source: 'console', type: 'decision' };
        document.controlPlane.readers.samples = { adapter: 'sample-reader', eligible: [{ $ref: 'localState' }] };
        document.delivery = [
            { streams: ['meter', 'samples'], to: ['archive', { $ref: 'localState' }] },
            { streams: ['decisions'], to: 'archive' }
        ];
        const { readers, delivery, objectOwners } = resolveCollection(document);
        assert.deepEqual(objectOwners, { 'works/meter': 'cell-a' });
        assert.deepEqual(readers.map(({ id }) => { return id; }), ['meter', 'samples']);
        const [, samples] = readers;
        assert.equal(samples.adapter, 'sample-reader');
        assert.deepEqual(samples.eligible, ['cell-a']);
        assert.deepEqual(samples.streams[0].from, { $secret: 'SAMPLES_URL' });
        assert.deepEqual(delivery.samples.to, ['archive', 'cell-a']);
        assert.deepEqual(delivery.decisions.to, ['archive']);
        document.delivery[0].from = 'cell-a';
        assert.throws(() => { return resolveCollection(document); }, /cannot declare from/u);
    });

    it('loads processing profiles and resolves output placement from workload assignments', () => {
        const directory = mkdtempSync(join(tmpdir(), 'scada-processing-'));
        try {
            const root = join(directory, 'plant.yaml');
            writeFileSync(root, 'machineTypes:\n  gauge:\n    signalTemplates:\n      - gauge\n    processingProfile: gauge.yaml\n');
            writeFileSync(join(directory, 'gauge.yaml'), 'outputs:\n  quality:\n    type: result\n');
            const document = {
                ...fixture(), ...readDeploymentDocument(root),
                namespace: [{ id: 'works', nodes: [{ id: 'meter', template: 'gauge' }] }]
            };
            document.controlPlane.workloads = { gauge: { run: 'processor', placement: { nodes: ['cell-a','cell-b'] },
                assignments: { meters: { machines: { type: 'gauge' }, placement: { preferred: 'cell-a', standby: 'cell-b' } } } } };
            document.delivery.quality = { to: 'archive' };
            const { outputs, delivery } = resolveCollection(document);
            assert.deepEqual(outputs.quality, {
                type: 'result', producers: [{ workload: 'gauge', machine: 'works/meter', nodes: ['cell-a','cell-b'] }]
            });
            assert.deepEqual(delivery.quality.to, ['archive']);
            document.servers[0].api = [{ id: 'state', url: 'https://192.0.2.10:8080' }];
            document.sources.console = { mode: 'push', api: 'state' };
            document.streams.ack = { source: 'console', type: 'ack' };
            document.delivery.ack = { to: ['archive', { $ref: 'localState' }] };
            const { events } = resolveCollection(document);
            assert.deepEqual(events.map(({ id, node, machine, to }) => { return [id, node, machine, to]; }), [
                ['quality', 'cell-a', 'works/meter', ['archive']], ['quality', 'cell-b', 'works/meter', ['archive']],
                ['ack', 'cell-a', 'works/meter', ['archive', 'cell-a']]
            ]);
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('binds topology to deployment settings without duplicating node profiles', () => {
        const document = fixture();
        document.controlPlane.deployment = {};
        document.controlPlane.nodes[0] = { id: 'cell-a', voter: true };
        document.profiles = { edge: { apps: { scada: { collector: { controlAgent: { heapMb: 64 } } } } } };
        document.servers[0].profile = { id: 'edge' };
        const config = bindControlInstallation(document, {
            namespace: 'works', etcd: { initialClusterToken: 'works-cluster', clientPort: 12379, peerPort: 12380 },
            secrets: { nodeTls: '{{node}}-client', controllerAuth: 'control-auth' }
        });
        assert.equal(config.namespace, 'works');
        assert.equal(config.initialClusterToken, 'works-cluster');
        assert.equal(config.queueMaxRecords, 8192);
        assert.equal(config.controllerAuthSecret, 'control-auth');
        assert.deepEqual(config.nodes[0], {
            id: 'cell-a', voter: true, clientTlsSecret: 'cell-a-client', capacity: 100, agent: { heapMb: 64 }
        });
    });
});
