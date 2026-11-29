import assert from 'node:assert/strict';
import opcuaRecord, { opcuaNumber } from '../../../src/infrastructure/opcua/opcuaRecord.js';

describe('opcuaTransformer', function() {
    it('maps a boolean true to routing key and numeric one', function() {
        const device = `cell-${Math.random().toString(36).slice(2, 6)}`;
        const row = opcuaRecord(device, 'sensor_ready', true, 1700000000000);
        assert.deepStrictEqual(
            row,
            {
                routingKey: `OPCUA.${device}.GET.sensor_ready.VALUE`,
                body: '{"ts":1700000000000,"value":1}'
            },
            'opcuaRecord did not map true to AMQP telemetry'
        );
    });

    it('maps a boolean false to zero', function() {
        assert.strictEqual(opcuaNumber(false), 0, 'opcuaNumber did not map false to zero');
    });

    it('keeps a finite number', function() {
        const value = Math.random() * 10;
        assert.strictEqual(opcuaNumber(value), value, 'opcuaNumber did not keep a finite number');
    });
});
