import assert from 'node:assert/strict';
import historyLagLoad from '../../../src/infrastructure/management/historyLagLoad.js';

describe('replicated history watermark observations', () => {
    function endpoint(context, passwordEnv) {
        return { kubernetes: { context, namespace: 'apps', pod: 'postgres-0', port: 5432 },
            database: 'store', username: 'observer', passwordEnv };
    }

    it('samples each database once for a group and compares matching machine watermarks', async () => {
        const tunnels = [];
        const machines = ['mill', 'line', 'offline', 'ahead'];
        const source = historyLagLoad({
            site: 'home', primary: endpoint('home', 'HOME_PASSWORD'), standby: endpoint('backup', 'BACKUP_PASSWORD'), machines
        }, { HOME_PASSWORD: 'one', BACKUP_PASSWORD: 'two' }, {
            async forward(options, use) {
                tunnels.push(options);
                return use(`http://127.0.0.1:${options.context === 'home' ? 15432 : 25432}`);
            },
            async query(connection, requested) {
                assert.equal(connection.user, 'observer');
                assert.equal(connection.database, 'store');
                assert.deepEqual(requested, machines);
                if (connection.port === 15432) {
                    assert.equal(connection.password, 'one');
                    return new Map([['mill', 4100], ['line', 1000], ['offline', 1000], ['ahead', 1000]]);
                }
                assert.equal(connection.port, 25432);
                assert.equal(connection.password, 'two');
                return new Map([['mill', 1000], ['line', 1000], ['ahead', 2000]]);
            }
        });
        assert.equal(source.site, 'home');
        assert.deepEqual(await source.sample(), [
            { name: 'history-watermark-lag', resource: 'mill', unit: 's', value: 3.1 },
            { name: 'history-watermark-lag', resource: 'line', unit: 's', value: 0 },
            { name: 'history-watermark-lag', resource: 'offline', unit: 's', error: 'standby has no stored observations' },
            { name: 'history-watermark-lag', resource: 'ahead', unit: 's', value: 0 }
        ]);
        assert.deepEqual(tunnels, ['home', 'backup'].map((context) => {
            return { context, namespace: 'apps', target: 'pod/postgres-0', port: 5432, timeout: 4000 };
        }));
    });

    it('distinguishes a failed database read from a missing primary observation', async () => {
        const args = {
            site: 'home', primary: endpoint('home', 'HOME_PASSWORD'), standby: endpoint('backup', 'BACKUP_PASSWORD'), machines: ['mill']
        };
        const env = { HOME_PASSWORD: 'one', BACKUP_PASSWORD: 'two' };
        const forward = async ({ context }, use) => {
            return use(`http://127.0.0.1:${context === 'home' ? 15432 : 25432}`);
        };
        const empty = historyLagLoad(args, env, { forward, async query() { return new Map(); } });
        assert.equal((await empty.sample())[0].error, 'primary has no stored observations');
        const offline = historyLagLoad(args, env, {
            forward,
            async query({ port }) {
                if (port === 25432) { throw new Error('hidden database output'); }
                return new Map([['mill', 2000]]);
            }
        });
        assert.equal((await offline.sample())[0].error, 'standby history unavailable');
    });
});
