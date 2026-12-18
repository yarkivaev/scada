import assert from 'node:assert/strict';
import modbusDelivery from '../../../src/application/runtime/modbusDelivery.js';
import registerPublish from '../../../src/infrastructure/ingest/mqtt/registerPublish.js';
describe('Queued Modbus measurements', () => {
    it('routes decoded legacy telemetry to durable queue without MQTT connection', async () => {
        const queued = [];
        const context = { deliveryQueue: { async accept(event, recipients) { queued.push({ event, recipients }); } }, report() {} };
        const destinations = [{ id:'owner',type:'amqp',url:'amqp://owner' }];
        const pipeline = modbusDelivery({ delivery:'spooled',url:'mqtt://unused',config:{},sinks:destinations },context,(url,config) => {
            return { async start() { await config.output.write([{topic:'MX210/drive-1/GET/AI1/VALUE',payload:'{"ts":1,"value":4}'}]); } };
        });
        await pipeline.start();
        assert.equal(queued[0].event.routingKey,'MX210.drive-1.GET.AI1.VALUE');
        assert.equal(queued[0].event.body.toString(),'{"ts":1,"value":4}');
        assert.equal(typeof queued[0].event.eventId,'string');
        assert.deepEqual(queued[0].recipients,destinations);
    });
    it('stores the configured origin alongside the unchanged measurement before publication', async () => {
        const queued = [];
        const spec = { delivery: 'spooled', url: 'mqtt://unused', config: {}, observationOrigin: 'edge-1',
            sinks: [{ id: 'legacy-owner', type: 'amqp', url: 'amqp://owner' }] };
        const context = { deliveryQueue: { async accept(event) { queued.push(event); } } };
        const publish = (_url, config) => {
            return {
                start() { return config.output.write([{ topic: 'MX210/icht-2/GET/AI1/VALUE', payload: '{"ts":1,"value":4}' }]); }
            };
        };
        await modbusDelivery(spec, context, publish).start();
        assert.equal(queued[0].body.toString(), '{"ts":1,"value":4}');
        assert.deepEqual(queued[0].options, { headers: { 'scada-collector-origin': 'edge-1' } });
        assert.throws(() => { return modbusDelivery({ ...spec, observationOrigin: '' }, context, publish); }, /Invalid Modbus observation origin/u);
    });
});
it('routes grouped serial bus observations only to each owning history receiver', async () => {
    const queued = [];
    const destinations = [1, 2].map((number) => { return { id: `drive${number}`, type: 'amqp', url: `amqp://drive${number}`, routingKeyPrefix: `COOLING.drive-${number}.` }; });
    const pipeline = modbusDelivery({ delivery: 'spooled', url: 'mqtt://unused', config: {}, sinks: destinations },
        { deliveryQueue: { async accept(event, recipients) { queued.push({ event, recipients }); } } }, (url, config) => {
            return { start() { return config.output.write([{ topic: 'COOLING/drive-2/GET/AI1/VALUE', payload: '{"ts":1,"value":4}' }]); } };
        });
    await pipeline.start();
    assert.deepEqual(queued[0].recipients.map((item) => { return item.id; }), ['drive2']);
});

it('preserves valid readings and source heartbeat when a Modbus float is not finite', async () => {
    const received = [];
    const warnings = [];
    const stem = 'COOLING/drive-1/GET';
    const transformer = registerPublish([
        { point: 'holding:100:abcd', topic: `${stem}/T01/VALUE` },
        { point: 'holding:102:abcd', topic: `${stem}/T02/VALUE` },
        { point: 'holding:104:abcd', topic: `${stem}/T03/VALUE` }
    ], 100, { accept(record) { received.push(record); } }, { warn(message) { warnings.push(message); } });
    await transformer.accept([0x7fc0, 0, 0x7f80, 0, 0x41a0, 0]);
    assert.deepEqual(received.map(({ topic, payload }) => { return [topic, JSON.parse(payload).value]; }), [
        [`${stem}/T03/VALUE`, 20], [`${stem}/source_alive/VALUE`, 1]
    ]);
    assert.equal(warnings.length, 2);
    assert.match(warnings[0], /T01.*NaN/u);
    assert.match(warnings[1], /T02.*Infinity/u);
});
