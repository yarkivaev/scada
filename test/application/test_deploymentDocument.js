import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { expand, readDeploymentDocument } from '../../src/infrastructure/deploy/index.js';

describe('deployment document phase selection', () => {
    let folder;
    let filename;
    beforeEach(() => {
        folder = mkdtempSync(join(tmpdir(), 'deployment-phase-'));
        filename = join(folder, 'fixture.yaml');
        writeFileSync(join(folder, 'controls.yaml'), 'controller:\n  enabled: false\n  phases:\n    active:\n      enabled: true\n');
        writeFileSync(filename, [
            'include: controls.yaml',
            'deploymentPhase:', '  section: controller', '  selection: selectedPhase', '  fields:', '    - enabled'
        ].join('\n'));
    });
    afterEach(() => { rmSync(folder, { recursive: true, force: true }); });
    it('keeps the default when the caller selects no phase', () => {
        const { controller, deploymentPhase } = readDeploymentDocument(filename);
        assert.equal(controller.enabled, false);
        assert.equal(deploymentPhase, undefined);
    });
    it('selects the phase with a path or URL fragment without creating a second file', () => {
        const url = pathToFileURL(filename);
        url.hash = 'active';
        assert.deepEqual(readDeploymentDocument(url), readDeploymentDocument(`${filename}#active`));
        assert.equal(readDeploymentDocument(url).controller.enabled, true);
    });
    it('rejects phases absent from the declared policy', () => {
        assert.throws(() => { readDeploymentDocument(`${filename}#missing`); }, /Invalid controller phase/u);
    });
});

describe('deployment source catalog', () => {
    const document = {
        namespace: [{ id: 'mill', nodes: [{ id: 'weight' }] }],
        profiles: { collector: {} },
        servers: [{
            id: 'reader', profile: { id: 'collector' }, api: [{ id: 'bus', url: 'amqp://reader.example.invalid' }]
        }],
        sources: { scale: { address: 'mysql://scale.example.invalid:3306/measurements' } },
        routes: {
            reader: {
                objects: ['mill'],
                fan_in: [{ source: 'scale', query: { unit: 7 }, name: 'mill/weight' }],
                publishes: { bus: [{ name: 'mill/weight', contract: 'weights' }] }
            }
        }
    };

    it('resolves catalog addresses and broker publications from the routing document', () => {
        const legacy = {
            ...document,
            routes: undefined,
            servers: [{
                ...document.servers[0],
                api: [{
                    ...document.servers[0].api[0],
                    publishes: document.routes.reader.publishes.bus
                }],
                objects: ['mill'],
                fan_in: [{ from: 'mysql://scale.example.invalid:3306/measurements?unit=7', name: 'mill/weight' }]
            }]
        };
        assert.deepEqual(expand(document), expand(legacy));
        const resolved = readDeploymentDocument(pathToFileURL(import.meta.filename), () => { return document; });
        assert.deepEqual(resolved.servers, legacy.servers);
        assert.equal(resolved.routes, undefined);
        assert.equal(document.servers[0].fan_in, undefined);
    });

    it('rejects unresolved or ambiguous routing references', () => {
        assert.throws(() => { expand({ ...document, sources: {} }); }, /Unknown source scale/u);
        assert.throws(() => { expand({ ...document, routes: { absent: {} } }); }, /Unknown routing server absent/u);
        assert.throws(() => {
            expand({ ...document, routes: { reader: { publishes: { unknown: [] } } } });
        }, /Unknown routing API unknown/u);
        assert.throws(() => {
            expand({ ...document, servers: [{ ...document.servers[0], fan_in: [] }] });
        }, /declares fan_in twice/u);
    });
});

describe('node history rules', () => {
    it('keeps legacy owners and replicas when history only changes retention', () => {
        const input = {
            servers: [{ id: 'producer' }, { id: 'spare' }],
            controlPlane: {
                localState: { placements: { producer: ['mill/unit'] } },
                history: { replicas: { unit: { standby: 'spare' } } }
            },
            history: { producer: { retentionDays: 7 } }
        };
        const document = readDeploymentDocument(pathToFileURL(import.meta.filename), () => { return input; });
        assert.deepEqual(document.controlPlane, input.controlPlane);
    });
    it('projects owner and standby groups while keeping archive and retention declarations', () => {
        const folder = mkdtempSync(join(tmpdir(), 'history-placement-'));
        const file = join(folder, 'plant.yaml');
        try {
            writeFileSync(file, [
                'servers:', '  - id: producer', '  - id: spare', '  - id: archive',
                'controlPlane:', '  readers: {}', 'history:', '  producer:', '    state: mill/unit',
                '    retentionDays: 7', '  spare:', '    cache:', '      unit:', '        - unit.load',
                '    restore:', '      unit:', '        exchange: restored', '  archive:', '    archive: delivered'
            ].join('\n'));
            const document = readDeploymentDocument(file);
            assert.deepEqual(document.controlPlane.localState.placements, { producer: ['mill/unit'] });
            assert.deepEqual(document.controlPlane.history.replicas, { unit: { exchange: 'restored', standby: 'spare' } });
            assert.equal(document.history.producer.retentionDays, 7);
        } finally {
            rmSync(folder, { recursive: true, force: true });
        }
    });
});
