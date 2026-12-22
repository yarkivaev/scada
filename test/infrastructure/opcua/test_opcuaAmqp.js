import assert from 'node:assert/strict';
import publishRecord, { TELEMETRY } from '../../../src/infrastructure/opcua/publishOpcuaRecord.js';

describe('opcuaAmqp', function() {
    it('includes routing metadata for the supervisor STOMP reader', function() {
        const records = [];
        publishRecord({ publish(exchange, routing, body, options) { records.push(options.headers); } },
            { routingKey: 'OPCUA.cell-demo.GET.sensor_ready.VALUE', body: '{"ts":1,"value":1}' });
        assert.strictEqual(records[0]['scada-route'], 'OPCUA.cell-demo.GET.sensor_ready.VALUE');
    });
    it('cannot lose STOMP routing metadata through the durable sink', async function() {
        const seen = [];
        const key = 'OPCUA.test-reader-2.GET.source_alive.VALUE';
        await publishRecord({async write(records) {seen.push(...records);}}, {routingKey:key,body:'{"ts":1,"value":1}'});
        assert.strictEqual(seen[0].options.headers?.['scada-route'],key,'Cannot route durable telemetry to its supervisor metric');
    });
    it('requires routed publisher confirmation for a durable page record', async function() {
        const records = [];
        await publishRecord({ async write(rows) { records.push(...rows); } },
            { routingKey: 'OPCUA.test-reader-1.GET.weight.VALUE', body: '{"ts":1,"value":42}' });
        assert.strictEqual(records[0].options.mandatory, true);
    });
    it('marks direct AMQP publications mandatory as well', function() {
        let options;
        publishRecord({ publish(exchange, key, body, settings) { options = settings; return true; } },
            { routingKey: 'OPCUA.test-reader-1.GET.weight.VALUE', body: '{"ts":1,"value":42}' });
        assert.strictEqual(options.mandatory, true);
    });
    it('publishes a telemetry record to scada.telemetry', function() {
        const seen = [];
        const key = `OPCUA.tlc-${Math.random().toString(36).slice(2)}.GET.sensor_ready.VALUE`;
        publishRecord({
            publish(exchange, routing, body) {
                seen.push({ exchange, routing, body: body.toString() });
                return true;
            }
        }, { routingKey: key, body: '{"ts":1,"value":1}' });
        assert.strictEqual(
            seen[0].exchange === TELEMETRY && seen[0].routing === key,
            true,
            'publishRecord did not send the OPC UA record to scada.telemetry'
        );
    });
});
