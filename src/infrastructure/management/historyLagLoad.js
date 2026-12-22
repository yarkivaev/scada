/** Compare persisted observation timestamps for the same machines on two history stores. */
import pg from 'pg';
import kubeObservation from './kubeObservation.js';
import { kubectlPortForward } from './kubectlPortForward.js';

async function queryWatermarks(connection, machines) {
    const client = new pg.Client({
        ...connection, connectionTimeoutMillis: 1500, query_timeout: 3000,
        options: '-c default_transaction_read_only=on -c statement_timeout=2000 -c enable_seqscan=off'
    });
    client.on('error', () => {
        // The client also rejects pending queries when its transport closes.
    });
    try {
        await client.connect();
        const { rows } = await client.query(`
            SELECT requested.machine, (
                SELECT time_ms FROM history_observations WHERE machine = requested.machine
                ORDER BY time_ms DESC LIMIT 1
            ) AS "timestampMs"
            FROM unnest($1::text[]) AS requested(machine)`, [machines]);
        return new Map(rows.filter(({ timestampMs }) => {
            return timestampMs !== null && Number.isSafeInteger(Number(timestampMs));
        }).map(({ machine, timestampMs }) => { return [machine, Number(timestampMs)]; }));
    } finally {
        await client.end();
    }
}

async function readService(address, machines, run) {
    const search = new URLSearchParams({ machines: machines.join(',') });
    const { observations } = await kubeObservation(address, `/v1/history/last-observations?${search}`, run);
    if (!Array.isArray(observations) || observations.length !== machines.length ||
        observations.some((row, index) => {
            return row?.machine !== machines[index] ||
                (row.timestampMs !== null && (!Number.isSafeInteger(row.timestampMs) || row.timestampMs < 0));
        })) { throw new Error('invalid history observation response'); }
    return new Map(observations.filter(({ timestampMs }) => { return timestampMs !== null; })
        .map(({ machine, timestampMs }) => { return [machine, timestampMs]; }));
}

function databaseReader({ kubernetes, database, username, passwordEnv }, env, machines, forward, query) {
    const password = env[passwordEnv];
    if (!password) { throw new Error(`missing credential ${passwordEnv}`); }
    const { context, namespace, pod, port } = kubernetes;
    return () => {
        return forward({ context, namespace, target: `pod/${pod}`, port, timeout: 4000 }, (address) => {
            const loopback = new URL(address);
            return query({ host: loopback.hostname, port: Number(loopback.port), database, user: username, password }, machines);
        });
    };
}

function reader(store, env, machines, { forward, query, run }) {
    const read = Object.hasOwn(store.kubernetes, 'service') ?
        () => { return readService(store.kubernetes, machines, run); } :
        databaseReader(store, env, machines, forward, query);
    return () => { return read().catch(() => { return null; }); };
}

function lag(resource, primary, standby) {
    const metric = { name: 'history-watermark-lag', resource, unit: 's' };
    if (!primary) { return { ...metric, error: 'primary history unavailable' }; }
    if (!standby) { return { ...metric, error: 'standby history unavailable' }; }
    if (!primary.has(resource)) { return { ...metric, error: 'primary has no stored observations' }; }
    if (!standby.has(resource)) { return { ...metric, error: 'standby has no stored observations' }; }
    return { ...metric, value: Math.max(0, primary.get(resource) - standby.get(resource)) / 1000 };
}

export default function historyLagLoad({ site, primary, standby, machines }, env, options = {}) {
    const readers = { forward: kubectlPortForward, query: queryWatermarks, ...options };
    const readPrimary = reader(primary, env, machines, readers);
    const readStandby = reader(standby, env, machines, readers);
    return { site, async sample() {
        const [primaryWatermarks, standbyWatermarks] = await Promise.all([readPrimary(), readStandby()]);
        return machines.map((machine) => { return lag(machine, primaryWatermarks, standbyWatermarks); });
    } };
}
