/** Read configured Prometheus instant queries as site load observations. */
import command from './command.js';
import responseJson from './responseJson.js';
import { urlOf } from './protocol.js';

const maxSeries = 200;
const maxBytes = 1024 * 1024;
const proxyConcurrency = 6;
const proxySampleTimeout = 8000;
const pending = [];
let proxiesRunning = 0;

function limitedProxy(query) {
    return new Promise((resolve, reject) => {
        function start() {
            proxiesRunning += 1;
            Promise.resolve().then(query).then(resolve, reject).finally(() => {
                proxiesRunning -= 1;
                pending.shift()?.();
            });
        }
        if (proxiesRunning < proxyConcurrency) { start(); } else { pending.push(start); }
    });
}

function rowsOf({ resultType, result }) {
    if (resultType === 'scalar') {
        return [{ value: result }];
    }
    if (resultType === 'vector' && Array.isArray(result)) {
        return result;
    }
    return [];
}

function observations(data, base, resourceLabel) {
    return rowsOf(data).flatMap((series) => {
        const raw = series?.value?.[1];
        if (typeof raw !== 'string' || !raw.trim() || !Number.isFinite(Number(raw))) {
            return [];
        }
        const label = resourceLabel && series.metric?.[resourceLabel];
        return [{
            ...base, value: Number(raw),
            ...(typeof label === 'string' && label && { resource: label.replace(/\p{Cc}/gu, '') })
        }];
    });
}

function queryRows({ status, data }, base, resourceLabel) {
    if (status !== 'success' || !data) {
        return [{ ...base, error: 'Prometheus query failed' }];
    }
    const rows = observations(data, base, resourceLabel);
    if (rows.length > maxSeries) {
        return [{ ...base, error: 'too many Prometheus series for this query' }];
    }
    return rows.length ? rows : [{ ...base, error: 'no finite Prometheus samples' }];
}

async function measure(readQuery, deadline, { name, query, unit, resourceLabel }) {
    const base = { name, unit };
    const search = new URLSearchParams({ query, limit: String(maxSeries + 1) });
    try {
        return queryRows(await readQuery(search, deadline), base, resourceLabel);
    } catch {
        return [{ ...base, error: 'Prometheus query failed' }];
    }
}

function queryOrigin(url, internalService, tokenEnv) {
    if (!internalService) { return urlOf(url); }
    const target = new URL(url);
    const service = /^[a-z0-9-]+\.[a-z0-9-]+\.svc(?:\.cluster\.local)?$/u.test(target.hostname);
    if (!service || target.protocol !== 'http:' || tokenEnv || target.username || target.password
        || target.pathname !== '/' || target.search || target.hash) {
        throw new Error('internal Prometheus must be an unauthenticated Kubernetes service origin');
    }
    return target;
}

function httpQuery({ url, internalService, tokenEnv }, env) {
    const endpoint = new URL('/api/v1/query', queryOrigin(url, internalService, tokenEnv));
    const token = tokenEnv && env[tokenEnv];
    if (tokenEnv && !token) {
        throw new Error(`missing credential ${tokenEnv}`);
    }
    const headers = token ? { authorization: `Bearer ${token}` } : {};
    return async (search) => {
        const target = new URL(endpoint);
        target.search = search.toString();
        const response = await fetch(target, { method: 'GET', headers, redirect: 'error', signal: AbortSignal.timeout(10000) });
        if (!response.ok) { throw new Error('Prometheus query failed'); }
        return responseJson(response, maxBytes);
    };
}

function kubernetesQuery({ context, namespace, service, port }, run) {
    const root = `/api/v1/namespaces/${namespace}/services/http:${service}:${port}/proxy/api/v1/query`;
    return (search, deadline) => {
        return limitedProxy(async () => {
            const timeout = Math.min(6000, Math.floor(deadline - performance.now()));
            if (timeout <= 0) { throw new Error('Prometheus query deadline'); }
            const path = `${root}?${search}`;
            const output = await run('kubectl', ['get', `--context=${context}`, '--request-timeout=5s', '--raw', path], timeout);
            if (Buffer.byteLength(output, 'utf8') > maxBytes) { throw new Error('Prometheus response too large'); }
            return JSON.parse(output);
        });
    };
}

export default function prometheusLoad(config, env = process.env, { run = command } = {}) {
    const { site, metrics, kubernetes } = config;
    const readQuery = kubernetes ? kubernetesQuery(kubernetes, run) : httpQuery(config, env);
    return { site, async sample() {
        const deadline = performance.now() + proxySampleTimeout;
        const groups = await Promise.all(metrics.map((metric) => { return measure(readQuery, deadline, metric); }));
        return groups.flat();
    } };
}
