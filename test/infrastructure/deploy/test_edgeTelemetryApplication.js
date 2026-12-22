import assert from 'node:assert/strict';
import edgeTelemetryApplication from '../../../src/infrastructure/deploy/edgeTelemetryApplication.js';

const env = {
    CLICKHOUSE_URL: 'http://clickhouse.example.test', CLICKHOUSE_USER: 'telemetry', CLICKHOUSE_PASSWORD: 'fixture',
    AMQP_URL: 'amqp://broker.example.test', AMQP_METRICS_QUEUE: 'readings'
};

describe('edge telemetry AMQP topology ownership', function() {
    for (const [flag, expected] of [['true', true], [undefined, undefined], ['false', undefined], ['TRUE', undefined], ['1', undefined]]) {
        it(`forwards predeclared mode for AMQP_PREDECLARED_TOPOLOGY=${flag}`, async function() {
            let predeclared;
            await edgeTelemetryApplication({
                env: { ...env, AMQP_PREDECLARED_TOPOLOGY: flag }, config: {}, args: []
            }, ({ inputOptions }) => { predeclared = inputOptions.predeclared; });
            assert.equal(predeclared, expected);
        });
    }
});
