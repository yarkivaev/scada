import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import compileNamedControlCatalog from '../../src/application/deploy/compileNamedControlCatalog.js';
import expand from '../../src/application/deploy/expand.js';
import { namedLocalConsumers } from '../../src/application/deploy/compileLocalConsumers.js';
import { resolveWorkloads } from '../../src/application/deploy/namedProcessing.js';
import normalizeControlPlane, { bindControlInstallation } from '../../src/application/deploy/normalizeControlPlane.js';
import paths from '../../src/application/deploy/paths.js';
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

    it('binds a workload profile to its inputs and publishes qualified output streams', () => {
        const directory = mkdtempSync(join(tmpdir(), 'scada-parameterized-processing-'));
        try {
            const root = join(directory, 'plant.yaml');
            writeFileSync(root, 'controlPlane:\n  fragments:\n    - workloads.yaml\n');
            writeFileSync(join(directory, 'workloads.yaml'), [
                'controlPlane:', '  workloads:', '    quality-meter:', '      processingProfile: gauge.yaml',
                '      with:', '        objectPath: works/meter', '      placement:', '        eligible:', '          - cell-a', ''
            ].join('\n'));
            writeFileSync(join(directory, 'gauge.yaml'), [
                'inputs:', '  signals:', '    current: "{{objectPath}}/electrical/current"',
                'outputs:', '  quality:', '    type: result', '    path: "quality/{{objectPath}}"', ''
            ].join('\n'));
            const document = fixture();
            const loaded = readDeploymentDocument(root);
            Object.assign(document.controlPlane, loaded.controlPlane);
            document.workloadProcessingProfiles = loaded.workloadProcessingProfiles;
            document.machineTypes = { gauge: {} };
            document.namespace = [{ id: 'works', nodes: [{ id: 'meter', type: 'gauge' }] }];
            document.delivery['quality-meter.quality'] = { to: ['archive', { $ref: 'localState' }] };
            const workload = resolveWorkloads(document)['quality-meter'];
            assert.deepEqual(workload.nodes, ['cell-a']);
            assert.deepEqual(workload.assignments[0].machines, [{ id: 'meter', path: 'works/meter', type: 'gauge' }]);
            assert.equal(workload.assignments[0].processing.inputs.signals.current, 'works/meter/electrical/current');
            const { outputs, events } = resolveCollection(document);
            assert.deepEqual(outputs['quality-meter.quality'], {
                type: 'result', path: 'quality/works/meter', producers: [{ workload: 'quality-meter', machine: 'works/meter', nodes: ['cell-a'] }]
            });
            assert.deepEqual(events[0], { id: 'quality-meter.quality', type: 'result', node: 'cell-a', machine: 'works/meter',
                path: 'quality/works/meter', to: ['archive', 'cell-a'] });
        } finally {
            rmSync(directory, { recursive: true, force: true });
        }
    });

    it('retains a shared legacy output across machine profiles with different paths', () => {
        const document = fixture();
        document.namespace = [{ id: 'works', nodes: [{ id: 'meter', type: 'gauge' }, { id: 'press', type: 'press' }] }];
        document.processingProfiles = {
            gauge: { outputs: { quality: { type: 'result', path: 'works/meter/quality' } } },
            press: { outputs: { quality: { type: 'result', path: 'works/press/quality' } } }
        };
        document.controlPlane.workloads = { quality: { run: 'processing', placement: { nodes: ['cell-a'] },
            assignments: { meter: { placement: { preferred: 'cell-a' } }, press: { placement: { preferred: 'cell-a' } } } } };
        const { outputs } = resolveCollection(document);
        assert.deepEqual(outputs.quality, { type: 'result', producers: [
            { workload: 'quality', machine: 'works/meter', nodes: ['cell-a'] },
            { workload: 'quality', machine: 'works/press', nodes: ['cell-a'] }
        ] });
    });

    it('derives named stream branches and mapping channels below directly typed objects', () => {
        const document = fixture();
        delete document.externalPublications;
        document.namespace = [{ id: 'works', nodes: [{ id: 'meter', type: 'gauge' }] }];
        document.machineTypes = { gauge: {} };
        document.streams.meter.path = 'works/meter/electrical';
        document.sources.gateway.signals = ['running'];
        document.profiles = { standard: {} };
        document.servers = document.servers.map((server) => { return { ...server, profile: { id: 'standard' } }; });
        const result = expand(document);
        assert.deepEqual(result.namespace[0].nodes[0], {
            id: 'meter', type: 'gauge', nodes: [{ id: 'electrical', nodes: [{ id: 'current' }, { id: 'running' }] }]
        });
        assert.deepEqual(result.servers[0].fan_in[0].mapping, { current: 4 });
        assert.deepEqual(paths(document), paths(result));
    });

    it('allows a processing workload to publish results for a non-machine object', () => {
        const document = fixture();
        document.namespace = [{ id: 'works', nodes: [{ id: 'meter', type: 'gauge' }] }];
        document.controlPlane.workloads = { summary: { processingProfile: 'aggregate.yaml',
            with: { objectPath: 'works' }, placement: { eligible: ['cell-b'] } } };
        document.workloadProcessingProfiles = { summary: { outputs: { summary: { type: 'result', path: '{{objectPath}}/summary' } } } };
        document.delivery['summary.summary'] = { to: 'archive' };
        const { outputs, events } = resolveCollection(document);
        assert.deepEqual(resolveWorkloads(document).summary.assignments[0].machines, []);
        assert.deepEqual(outputs['summary.summary'].producers, [{ workload: 'summary', machine: 'works', nodes: ['cell-b'] }]);
        assert.deepEqual(events[0], { id: 'summary.summary', type: 'result', node: 'cell-b',
            machine: 'works', path: 'works/summary', to: ['archive'] });
    });

    it('starts local event consumers from delivery types regardless of stream identifiers', () => {
        const document = fixture();
        document.sources.console = { mode: 'push' };
        document.streams['console.choices'] = { source: 'console', type: 'user_decisions' };
        document.streams['console.operations'] = { source: 'console', type: 'operations', output: 'works.operations' };
        document.delivery['console.choices'] = { to: [{ $ref: 'localState' }] };
        document.delivery['works.operations'] = { to: [{ $ref: 'localState' }] };
        const tasks = namedLocalConsumers(document, 'cell-a', { wire() { return { topics: [] }; } });
        assert.deepEqual(tasks.map(({ spec }) => { return spec.adapter; }), ['operation-sync', 'stomp-ingest']);
    });

    it('retains legacy event consumers when the stream type differs from the delivery ID', () => {
        const document = fixture();
        document.sources.console = { mode: 'push' };
        document.streams.operations = { source: 'console', type: 'operation' };
        document.delivery.operations = { to: 'cell-a' };
        const tasks = namedLocalConsumers(document, 'cell-a', { wire() { return { topics: [] }; } });
        assert.deepEqual(tasks.map(({ spec }) => { return spec.adapter; }), ['operation-sync']);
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
