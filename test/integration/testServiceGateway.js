import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { serviceGateway } from '@yarkivaev/scada/control';

describe('streaming service gateway', () => {
    const servers = [];
    async function serve(callback) {
        const server = http.createServer(callback).listen(0, '127.0.0.1');
        servers.push(server);
        await once(server, 'listening');
        return `http://127.0.0.1:${server.address().port}`;
    }
    afterEach(() => {
        for (const server of servers.splice(0)) { server.close(); server.closeAllConnections(); }
    });
    async function fixture(local, peer) {
        const gateway = serviceGateway({ node: 'a', timeoutMs: 250 });
        const entries = [{ service: 'live', node: 'b', url: await serve(peer) }, { service: 'live', node: 'a', url: await serve(local) }];
        gateway.replace(entries);
        const url = await serve((req, res) => { return gateway.forward('live', req, res); });
        return { url, gateway, entries };
    }
    it('retries a failed local read, preserves the query and strips credentials in both directions', async () => {
        let headers;
        const { url, gateway, entries } = await fixture((req, res) => { res.writeHead(503).end(); }, (req, res) => {
            ({ headers } = req);
            res.writeHead(200, { 'set-cookie': 'secret', 'x-api-key': 'secret' }).end(req.url);
        });
        const reply = await fetch(`${url}/data?id=42`, { headers: { authorization: 'secret', cookie: 'secret', 'last-event-id': '34' } });
        assert.equal(await reply.text(), '/data?id=42');
        assert.equal(headers.authorization, undefined);
        assert.equal(headers.cookie, undefined);
        assert.equal(headers['last-event-id'], '34');
        assert.equal(reply.headers.get('set-cookie'), null);
        assert.equal(reply.headers.get('x-api-key'), null);
        gateway.replace(entries);
        assert.deepEqual(gateway.candidates('live'), [entries[0]]);
    });
    it('never replays an ambiguous write', async () => {
        const bodies = [];
        const { url } = await fixture(async (req, res) => {
            for await (const part of req) { bodies.push(part.toString()); }
            res.destroy();
        }, (req, res) => { bodies.push('peer'); res.end(); });
        const reply = await fetch(url, { method: 'POST', body: 'write' });
        assert.equal(reply.status, 502);
        assert.deepEqual(bodies, ['write']);
    });
    it('fails over a timed out HEAD', async () => {
        const { url } = await fixture(() => {}, (req, res) => { res.writeHead(204).end(); });
        assert.equal((await fetch(url, { method: 'HEAD' })).status, 204);
    });
    it('streams events immediately and releases the upstream on disconnect', async () => {
        const closed = Promise.withResolvers();
        const { url } = await fixture((req, res) => {
            res.on('close', closed.resolve);
            res.writeHead(200, { 'content-type': 'text/event-stream' }).write('data: 1\n\n');
        }, assert.fail);
        const response = await fetch(url);
        const stream = response.body.getReader();
        assert.equal(new TextDecoder().decode((await stream.read()).value), 'data: 1\n\n');
        await stream.cancel();
        await closed.promise;
    });
});
