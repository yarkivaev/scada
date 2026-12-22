import { once } from 'node:events';
import { createServer } from 'node:https';
import controlClient from '../../application/control/controlClient.js';

const endpoint = '/v1/queues';

function reply(response, status, value) {
    response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    response.end(JSON.stringify(value));
}

async function body(request) {
    const chunks = [];
    let size = 0;
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 8192) {
            request.resume();
            throw new Error('Queue command body too large');
        }
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function sendMetrics(response, metrics) {
    response.writeHead(200, { 'content-type': 'text/plain; version=0.0.4', 'cache-control': 'no-store' });
    response.end(metrics());
}

async function accept(request, response, execute, { acl, metrics }) {
    const fingerprint = request.socket.getPeerCertificate().fingerprint256;
    if (!request.socket.authorized || !Object.hasOwn(acl, fingerprint)) {
        reply(response, 403, { error: 'Queue command forbidden' });
        return;
    }
    if (request.method === 'GET' && request.url === '/metrics' && metrics) {
        sendMetrics(response, metrics);
        return;
    }
    if (request.method !== 'POST' || request.url !== endpoint) {
        reply(response, 404, { error: 'Unknown queue control endpoint' });
        return;
    }
    const command = await body(request).catch(() => { return null; });
    try {
        reply(response, 200, { result: await execute(command, acl[fingerprint]) });
    } catch (error) {
        const status = error.message === 'Queue command forbidden' ? 403 : 422;
        reply(response, status, { error: 'Queue command rejected' });
    }
}

export async function queueServer(execute, { host, port, tls, acl, metrics }) {
    if (!tls?.cert || !tls?.key || !tls?.ca) { throw new Error('Queue control requires mutual TLS'); }
    const server = createServer({ ...tls, requestCert: true, rejectUnauthorized: true, minVersion: 'TLSv1.2',
        requestTimeout: 15000, headersTimeout: 10000 });
    server.on('request', (request, response) => { void accept(request, response, execute, { acl, metrics }); });
    server.listen(port, host);
    await once(server, 'listening');
    return { server, stop() { return new Promise((resolve) => { server.close(resolve); }); } };
}

export function queueClient(url, tls) {
    if (new URL(url).protocol !== 'https:' || !tls?.cert || !tls?.key || !tls?.ca) {
        throw new Error('Queue control client requires an HTTPS endpoint and personal certificate');
    }
    const send = controlClient({ endpoints: [url], tls, timeoutMs: 15000 });
    return async function execute(command) {
        try { return (await send(endpoint, command)).result; } catch (error) {
            if (error.statusCode) { throw new Error(`Queue control rejected the command (HTTP ${error.statusCode})`); }
            throw error;
        }
    };
}
