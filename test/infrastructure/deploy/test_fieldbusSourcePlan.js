import assert from 'node:assert/strict';
import { databaseSourceGroups, projectRegisterMaps, rawSerialDeviceList, sharedRegisterBus } from '../../../src/application/deploy/fieldbusSourcePlan.js';

describe('fieldbus source planning', function() {
    it('resolves portable points while preserving declared windows and aliases', function() {
        const layouts = [{ origin: 100, order: 'cdab', layout: [{ channel: 'input', offset: 3 }] }];
        assert.deepEqual(projectRegisterMaps([{ speed: 'input', counter: 'holding:8' }], ['modbus://example.test?at=4'], layouts),
            [{ speed: 'holding:7:cdab', counter: 'holding:8' }]);
        assert.deepEqual(projectRegisterMaps([{ speed: 'input' }], ['modbus://example.test'], layouts), [{ speed: 'holding:103:cdab' }]);
        assert.equal(projectRegisterMaps([{ speed: 'no-input' }], ['modbus://example.test'], layouts), null);
    });

    it('requires one shared RTU register window and independent raw serial ports', function() {
        const first = { name: 'intake-a', from: 'rtu:///dev/ttyUSB0:9600:8N2:1?at=4&count=12' };
        const second = { name: 'intake-b', from: 'rtu:///dev/ttyUSB0:9600:8N2:2?at=4&count=12' };
        const options = { label: 'intake', count: 12 };
        const bus = sharedRegisterBus([first, second], options);
        assert.deepEqual([bus.at, bus.count], ['4', '12']);
        assert.throws(() => { sharedRegisterBus([first, first], options); }, /duplicate Modbus/u);
        assert.throws(() => { sharedRegisterBus([first, { ...second, from: second.from.replace('at=4', 'at=5') }], options); }, /share one serial bus/u);
        const raw = { name: 'intake-c', from: 'rtu:///dev/ttyUSB2:9600:8N1' };
        const rawOptions = { label: 'intake', name({ name }) { return name; } };
        assert.equal(rawSerialDeviceList([raw], rawOptions), 'intake-c:/dev/ttyUSB2:9600:8N1');
        assert.throws(() => { rawSerialDeviceList([raw, raw], rawOptions); }, /duplicate intake/u);
        assert.throws(() => { rawSerialDeviceList([first], rawOptions); }, /register range/u);
    });

    it('coalesces database selectors per endpoint without copying URL credentials', function() {
        const rows = ['mysql://user:password@example.test/archive?unit=1', 'mysql://example.test:3306/archive?unit=2',
            'mysql://example.test:3307/archive?unit=3'].map((from) => { return { from }; });
        assert.deepEqual(databaseSourceGroups(rows, { port: 3306, identity: { user: { $secret: 'ARCHIVE_USER' } } }), [
            { host: 'example.test', port: 3306, database: 'archive', user: { $secret: 'ARCHIVE_USER' } },
            { host: 'example.test', port: 3307, database: 'archive', user: { $secret: 'ARCHIVE_USER' } }
        ]);
    });
});
