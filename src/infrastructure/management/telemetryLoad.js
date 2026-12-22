/** Read the age of configured plant API sensor readings through Kubernetes. */
import command from './command.js';

const refreshMs = 20000;
const sampleTimeoutMs = 8000;
const requestTimeoutMs = 6000;
const concurrentRequests = 4;

async function readState({ context, namespace, service, port }, machine, run, deadline) {
    const timeout = Math.min(requestTimeoutMs, Math.floor(deadline - performance.now()));
    if (timeout <= 0) { return null; }
    const path = `/api/v1/namespaces/${namespace}/services/http:${service}:${port}/proxy/api/v1/machines/${encodeURIComponent(machine)}/state`;
    const data = await run('kubectl', ['get', `--context=${context}`, '--request-timeout=5s', '--raw', path], timeout);
    const { items } = JSON.parse(data);
    if (!Array.isArray(items)) {
        throw new Error('invalid machine state');
    }
    return new Map(items.filter((item) => {
        return item?.found === true && typeof item.key === 'string' && typeof item.timestamp === 'string';
    }).map(({ key, timestamp }) => { return [key, Date.parse(timestamp)]; }));
}

function observation(machine, key, readings, now) {
    const metric = { name: 'telemetry-age', unit: 's', resource: `${machine}/${key}` };
    const timestamp = readings?.get(key);
    if (!readings) { return { ...metric, error: 'machine state unavailable' }; }
    if (!Number.isFinite(timestamp)) { return { ...metric, error: 'no reading' }; }
    if (timestamp > now) { return { ...metric, error: 'reading timestamp is in the future' }; }
    return { ...metric, value: (now - timestamp) / 1000 };
}

async function readStates(kubernetes, machines, run) {
    const deadline = performance.now() + sampleTimeoutMs;
    const readings = [];
    for (let start = 0; start < machines.length; start += concurrentRequests) {
        const batch = machines.slice(start, start + concurrentRequests);
        // eslint-disable-next-line no-await-in-loop
        readings.push(...await Promise.all(batch.map(([machine]) => {
            return readState(kubernetes, machine, run, deadline).catch(() => { return null; });
        })));
    }
    return readings;
}

export default function telemetryLoad({ site, kubernetes, sensors }, { now = Date.now, run = command } = {}) {
    const machines = Object.entries(sensors);
    const cache = { expires: 0, pending: undefined };

    function snapshot() {
        if (!cache.pending || now() >= cache.expires) {
            cache.expires = Infinity;
            cache.pending = readStates(kubernetes, machines, run).finally(() => { cache.expires = now() + refreshMs; });
        }
        return cache.pending;
    }

    async function sample() {
        const readings = await snapshot();
        const time = now();
        return machines.flatMap(([machine, keys], index) => {
            return keys.map((key) => { return observation(machine, key, readings[index], time); });
        });
    }
    return { site, sample };
}
