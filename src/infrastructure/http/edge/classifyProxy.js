import http from 'node:http';
import { errorResponse } from '@yarkivaev/simple-server';

const hop = 'x-scada-classify-hop';
const skipped = new Set(['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
    'te', 'trailers', 'transfer-encoding', 'upgrade', 'host', hop]);

function headers(req) {
    const out = { [hop]: '1' };
    Object.entries(req.headers).forEach(([name, value]) => {
        if (!skipped.has(name)) { out[name] = value; }
    });
    return out;
}

function wait(res) {
    errorResponse('UNAVAILABLE', 'classify owner is pending', 503).send(res);
}

function pump(req, res, target) {
    const url = new URL(req.url, target);
    const sent = http.request({
        protocol: url.protocol,
        hostname: url.hostname,
        port: url.port,
        path: `${url.pathname}${url.search}`,
        method: req.method,
        headers: headers(req)
    }, (incoming) => {
        res.writeHead(incoming.statusCode, incoming.headers);
        incoming.pipe(res);
    });
    sent.on('error', () => {
        if (!res.headersSent) { wait(res); }
    });
    req.on('aborted', () => { sent.destroy(); });
    req.pipe(sent);
}

/**
 * Replaces the plant request listener with classify routing.
 *
 * Local ownership keeps the previous handler. Foreign machines are proxied to
 * the active node's plant origin. A pending candidate answers 503.
 *
 * @param {object} httpServer - Node HTTP server from plantServer
 * @param {{decide: function}} owner - routing choice from classify-record
 * @param {object} urls - nodeId to plant origin
 *
 * @example
 *   installClassifyProxy(server, { decide() { return { kind: 'local' }; } }, {})
 */
export function installClassifyProxy(httpServer, owner, urls) {
    const previous = httpServer.listeners('request').slice();
    httpServer.removeAllListeners('request');
    httpServer.on('request', (req, res) => {
        if (req.headers[hop] === '1') {
            previous.forEach((fn) => { fn(req, res); });
            return;
        }
        const choice = owner.decide(req.url);
        if (choice.kind === 'local') {
            previous.forEach((fn) => { fn(req, res); });
            return;
        }
        if (choice.kind === 'proxy' && urls[choice.node]) {
            pump(req, res, urls[choice.node]);
            return;
        }
        wait(res);
    });
}
