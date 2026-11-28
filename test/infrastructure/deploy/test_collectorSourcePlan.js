import assert from 'node:assert/strict';
import { collectorCommand, collectorConsumerTasks, collectorSourceProcesses, parseSerialSource } from '../../../src/application/deploy/collectorSourcePlan.js';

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
