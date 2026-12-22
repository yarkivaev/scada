import assert from 'node:assert/strict';
import compileCollectorTasks from '../../../src/application/deploy/compileCollectorTasks.js';
import { rawSerialDevices } from '../../../src/application/deploy/fieldbusSourcePlan.js';
import { collectorCommand, collectorConsumerTasks, configuredCollectorAssignments, collectorSourceProcesses, parseSerialSource } from '../../../src/application/deploy/collectorSourcePlan.js';

const cli = {
    cli: ['node', 'collector.js'], dsl: 'fixture.yaml',
    publishers: { temperature: ['--adapter', 'serial-temperature'] },
    commands: [
        { scheme: 'rtu', leaf: 'temperature', publisher: 'temperature' },
        { scheme: 'rtu', args: ['--stream', { $ref: 'name' }] }
    ]
};

describe('collector source planning', function() {
    it('selects the first matching publisher or uses a typed stream reference', function() {
        const address = 'rtu:///dev/ttyS0:9600:8N1';
        assert.deepEqual(collectorCommand(address, 'fixture/temperature', cli),
            ['node', 'collector.js', '--dsl', 'fixture.yaml', '--adapter', 'serial-temperature']);
        assert.deepEqual(collectorCommand(address, 'fixture/pressure', cli),
            ['node', 'collector.js', '--dsl', 'fixture.yaml', '--stream', 'fixture/pressure']);
    });

    it('groups declared processes with their host devices', function() {
        const rows = [{ name: 'fixture/temperature', from: 'rtu:///dev/ttyS0:9600:8N1' }];
        const [planned] = collectorSourceProcesses(rows, {
            cli, descriptions: { temperature: { name: 'serial', env: { GROUP: { $ref: 'group' } } } },
            describe() { return { adapter: 'temperature', bindings: { group: 'fixture' } }; },
            project(_adapter, sources) {
                return { hostDevices: sources.map(({ from }) => { return parseSerialSource(from).path; }) };
            }
        });
        assert.equal(planned.adapter, 'temperature');
        assert.deepEqual(planned.env, { GROUP: 'fixture' });
        assert.deepEqual(planned.hostDevices, ['/dev/ttyS0']);
    });

    it('carries typed device specs through process grouping without reading the environment', function() {
        const [planned] = collectorSourceProcesses([{ name: 'fixture/temperature' }], {
            cli, descriptions: { temperature: { name: 'serial', env: { SETTINGS: 'opaque' } } },
            describe() { return { adapter: 'temperature', bindings: {} }; },
            project() { return { spec: { adapter: 'serial-temperature', setting: 7 } }; }
        });
        assert.deepEqual(planned.spec, { adapter: 'serial-temperature', setting: 7 });
    });

    it('compiles site consumers at the selected generation without rendering a release', function() {
        const compile = configuredCollectorAssignments({
            site: { pattern: '^fixture-[0-9]+$', bindings: { reading: '{{cluster}}' } },
            consumers: [{ id: 'sink', spec: { adapter: 'metrics', reading: { $ref: 'reading' } } }]
        }, {});
        const document = { servers: [], profiles: {} };
        assert.deepEqual(compile.site(document, { id: 'fixture-1' }, {}, 7), [
            { taskId: 'fixture-1/sink', specVersion: 1, generation: 7,
                spec: { adapter: 'metrics', reading: 'fixture-1', delivery: 'durable' } }
        ]);
        assert.throws(() => { compile.manifest({ edgeControlPlane: { enabled: true } }, { cluster: 'fixture-1' }); },
            /control catalog/u);
    });

    it('keeps typed serial task identity when the port changes', function() {
        function assignment(port) {
            const rows = [{ name: 'unit-a', from: `rtu:///dev/${port}:9600:8N1` }];
            const devices = rawSerialDevices(rows, { label: 'fixture', name({ name }) { return name; } });
            return compileCollectorTasks([{ identity: devices.map(({ name }) => { return name; }),
                spec: { adapter: 'temperature', source: { devices } } }])[0];
        }
        const first = assignment('ttyS4');
        const moved = assignment('ttyUSB0');
        assert.equal(first.taskId, moved.taskId);
        assert.notDeepEqual(first.spec.source, moved.spec.source);
        assert.deepEqual(first.spec.source.devices, [
            { name: 'unit-a', path: '/dev/ttyS4', baudRate: 9600, dataBits: 8, parity: 'none', stopBits: 1 }
        ]);
    });

    it('copies explicitly named tasks and rejects repeated identities', function() {
        const job = { taskId: 'fixture-reader', spec: { adapter: 'metrics' } };
        const [task] = compileCollectorTasks({ collectorTasks: [job] }, {}, 7);
        assert.deepEqual(task, { ...job, generation: 7, specVersion: 1 });
        assert.notEqual(task.spec, job.spec);
        assert.throws(() => { compileCollectorTasks({ collectorTasks: [job, job] }); }, /duplicate/u);
    });

    it('keeps declaration order, typed values, and generation for enabled consumers', function() {
        const [task] = collectorConsumerTasks([
            { id: 'unused', when: 'disabled', spec: {} },
            { id: 'history', when: 'enabled', spec: { adapter: 'history-collector', interval: { $ref: 'interval' } } }
        ], 'fixture', { enabled: true, interval: 5 }, 7);
        assert.deepEqual(task, {
            taskId: 'fixture/history', generation: 7, specVersion: 1,
            spec: { adapter: 'history-collector', interval: 5, delivery: 'durable' }
        });
    });
});
