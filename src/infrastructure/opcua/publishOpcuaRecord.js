export const TELEMETRY = 'scada.telemetry';

/**
 * Publishes one OPC UA metric record to scada.telemetry.
 *
 * @param {object} channel - amqplib channel
 * @param {{ routingKey: string, body: string }} record - telemetry record
 * @returns {boolean} publish accepted
 */
export default function publishRecord(channel, record) {
    if (typeof channel.write === 'function') {
        return channel.write([{
            exchange: TELEMETRY, routingKey: record.routingKey, body: Buffer.from(record.body),
            options: { contentType: 'application/json', headers: { 'scada-route': record.routingKey }, persistent: true, mandatory: true }
        }]);
    }
    return channel.publish(TELEMETRY, record.routingKey, Buffer.from(record.body), {
        contentType: 'application/json',
        headers: { 'scada-route': record.routingKey },
        persistent: true,
        mandatory: true
    });
}
