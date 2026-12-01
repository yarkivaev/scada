import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { createEdgeApi } from '../../../../src/infrastructure/http/edge/edgeApi.js';
import historyPg from '../../../../src/infrastructure/persistence/pg/history.js';

describe('read-only history observation API', () => {
    it('serves only allowlisted observation timestamps and leaves write authentication in place', async () => {
        const calls = [];
        const api = createEdgeApi({ history: {
            latestObservation(machine) {
                calls.push(machine);
                if (machine === 'stalled') { throw new Error('private database error'); }
                return machine === 'mill' ? 1234 : null;
            }
        } }, { token: 'pipeline-token', metricsEnabled: false, historyObservationMachines: ['mill', 'line', 'stalled'] });
        const server = createServer((req, res) => { return api.handle(req, res); });
        await new Promise(resolve => { server.listen(0, '127.0.0.1', resolve); });
        const base = `http://127.0.0.1:${server.address().port}/v1/history`;
        try {
            const sample = await fetch(`${base}/last-observations?machines=mill%2Cline`);
            assert.equal(sample.status, 200);
            assert.deepEqual(await sample.json(), {
                observations: [{ machine: 'mill', timestampMs: 1234 }, { machine: 'line', timestampMs: null }]
            });
            assert.equal((await fetch(`${base}/last-observations?machines=mill%2Cother`)).status, 400);
            assert.equal((await fetch(`${base}/last-observations?machines=mill%2Cmill`)).status, 400);
            assert.equal((await fetch(`${base}/observations?machine=mill`, { method: 'POST' })).status, 403);
            const stalled = await fetch(`${base}/last-observations?machines=stalled`);
            assert.equal(stalled.status, 503);
            assert.doesNotMatch(await stalled.text(), /private database error/u);
            assert.deepEqual(calls, ['mill', 'line', 'stalled']);
        } finally {
            server.closeAllConnections();
            await new Promise(resolve => { server.close(resolve); });
        }
    });

    it('reads a single persisted PostgreSQL timestamp for the requested machine', async () => {
        const requests = [];
        const history = historyPg({
            async query(query, parameters) {
                requests.push({ query, parameters });
                return { rows: parameters[0] === 'mill' ? [{ time_ms: '1234' }] : [] };
            }
        });
        assert.equal(await history.latestObservation('mill'), 1234);
        assert.equal(await history.latestObservation('line'), null);
        assert.deepEqual(requests.map(({ parameters }) => { return parameters; }), [['mill'], ['line']]);
        assert.ok(requests.every(({ query }) => { return query.endsWith('ORDER BY time_ms DESC LIMIT 1'); }));
    });
});
