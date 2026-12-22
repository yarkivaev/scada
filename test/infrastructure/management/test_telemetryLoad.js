import assert from 'node:assert/strict';
import telemetryLoad from '../../../src/infrastructure/management/telemetryLoad.js';

describe('telemetry freshness observations', () => {
    const kubernetes = { context: 'main', namespace: 'apps', service: 'site', port: 'http' };
    const instant = Date.parse('2026-01-01T00:00:05Z');

    it('reports only the ages of explicitly configured readings', async () => {
        const commands = [];
        let clock = instant;
        const source = telemetryLoad({ site: 'main', kubernetes, sensors: { mill: ['power', 'speed'] } }, {
            now: () => { return clock; },
            async run(binary, args, timeout) {
                commands.push([binary, args, timeout]);
                return JSON.stringify({ items: [
                    { key: 'power', found: true, value: 100, timestamp: '2026-01-01T00:00:00Z' },
                    { key: 'speed', found: false },
                    { key: 'private', found: true, value: 5, timestamp: '2026-01-01T00:00:03Z' }
                ] });
            }
        });
        const [power, speed] = await source.sample();
        assert.deepEqual(power, { name: 'telemetry-age', unit: 's', resource: 'mill/power', value: 5 });
        assert.deepEqual(speed, { name: 'telemetry-age', unit: 's', resource: 'mill/speed', error: 'no reading' });
        clock += 1000;
        assert.equal((await source.sample())[0].value, 6);
        assert.deepEqual(commands, [['kubectl', [
            'get', '--context=main', '--request-timeout=5s', '--raw',
            '/api/v1/namespaces/apps/services/http:site:http/proxy/api/v1/machines/mill/state'
        ], 6000]]);
    });

    it('isolates unavailable machines and reports future timestamps', async () => {
        const source = telemetryLoad({ site: 'main', kubernetes, sensors: { offline: ['power'], ahead: ['power'] } }, {
            now: () => { return instant; },
            async run(binary, args) {
                if (args.at(-1).includes('/offline/')) { throw new Error('private output'); }
                return JSON.stringify({ items: [{ key: 'power', found: true, timestamp: '2026-01-01T00:00:06Z' }] });
            }
        });
        assert.deepEqual((await source.sample()).map(({ resource, error }) => { return [resource, error]; }), [
            ['offline/power', 'machine state unavailable'], ['ahead/power', 'reading timestamp is in the future']
        ]);
    });

    it('limits concurrent Kubernetes requests per source', async () => {
        const sensors = Object.fromEntries(Array.from({ length: 7 }, (unused, index) => {
            return [`mill${index}`, ['power']];
        }));
        let running = 0;
        let peak = 0;
        const source = telemetryLoad({ site: 'main', kubernetes, sensors }, {
            async run() {
                running += 1;
                peak = Math.max(peak, running);
                await new Promise((resolve) => { setImmediate(resolve); });
                running -= 1;
                return '{"items":[]}';
            }
        });
        assert.equal((await source.sample()).length, 7);
        assert.equal(peak, 4);
    });
});
