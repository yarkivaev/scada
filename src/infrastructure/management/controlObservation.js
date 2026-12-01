import { createServer } from 'node:http';
import controlLoad from './controlLoad.js';

function reply(res, status, body, headers = {}) {
    res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store', ...headers });
    res.end(JSON.stringify(body));
}

/**
 * Read-only HTTP listener for an existing controller. Put it on a dedicated
 * internal listener and restrict access at the service boundary.
 */
export default function controlObservation({ keyPrefix, envPrefix = 'CONTROL', quorum = true } = {}, env = process.env) {
    const source = controlLoad({ envPrefix, keyPrefix, quorum }, env);
    let sampled;
    let pending;
    let updated = -Infinity;

    function sample() {
        if (performance.now() - updated < 5000) { return Promise.resolve(sampled); }
        pending ??= source.sample().then((metrics) => {
            sampled = { metrics };
            updated = performance.now();
            return sampled;
        }).finally(() => { pending = undefined; });
        return pending;
    }

    return async function observe(req, res) {
        if (req.url?.split('?', 1)[0] !== '/v1/observations/control') {
            reply(res, 404, { error: 'control observation not found' });
            return;
        }
        if (req.method !== 'GET') {
            reply(res, 405, { error: 'GET required' }, { allow: 'GET' });
            return;
        }
        try { reply(res, 200, await sample()); }
        catch { reply(res, 503, { error: 'control observation unavailable' }); }
    };
}

export function openControlObservation({ port, keyPrefix, onError }, env = process.env) {
    if (!Number.isInteger(port) || port < 1 || port > 65535) {
        throw new TypeError('Invalid control observation port');
    }
    const server = createServer(controlObservation({ keyPrefix }, env));
    server.on('error', onError);
    server.listen(port, '0.0.0.0');
    return server;
}
