/**
 * Coerces OPC UA bool/number to a metrics numeric value.
 *
 * @param {*} value - raw node value
 * @returns {number} 0, 1, or the original number
 */
export function opcuaNumber(value) {
    if (value === true) {
        return 1;
    }
    if (value === false) {
        return 0;
    }
    if (typeof value === 'number' && Number.isFinite(value)) {
        return value;
    }
    throw new Error(`opcua value is not numeric: ${String(value)}`);
}

/** Wire key emitted for a pinned OPC UA channel on the telemetry exchange. */
export function opcuaRoutingKey(device, key) {
    return `OPCUA.${device}.GET.${key}.VALUE`;
}

/**
 * Maps an OPC UA sample to an AMQP telemetry record.
 *
 * @example
 *   const row = opcuaRecord('cell-demo', 'sensor_ready', true);
 *   row.routingKey === 'OPCUA.cell-demo.GET.sensor_ready.VALUE';
 *
 * @param {string} device - MQTT/AMQP device id
 * @param {string} key - sensor key
 * @param {*} value - OPC UA value
 * @param {number} [ts] - epoch millis
 * @param {string} [route] - document path, when the chart names one
 * @returns {{ routingKey: string, body: string }}
 */
export default function opcuaRecord(device, key, value, ts = Date.now(), route = '') {
    return {
        routingKey: route.length > 0 ? route : opcuaRoutingKey(device, key),
        body: JSON.stringify({ ts, value: opcuaNumber(value) })
    };
}
