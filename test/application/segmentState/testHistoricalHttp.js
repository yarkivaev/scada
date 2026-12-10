import assert from 'node:assert/strict';
import { Readable } from 'node:stream';

const token = 'test-service-token';
const targetId = 'demo/phase';
const request = {
    targetId,
    commandId: 'historical-request',
    range: { start: 10, end: 20 },
    requiredContext: { start: 0, end: 30 },
    requiredPosition: 4,
    rulesVersion: '3',
    input: { reference: 'archive/demo/10' }
};
const command = {
    targetId,
    commandId: 'historical-proposal',
    expectedRevision: 4,
    segments: [{ start: 10, end: 20, state: 'off' }]
};
const receipt = { position: 5, segmentIds: ['phase-5'], annotationIds: [] };
const baseUrl = 'http://history.invalid';

let historicalAdmissionRoutes;
let historicalProposalRoutes;
let historicalHttpClient;

function response(body, status = 200) {
    return Response.json(body, { status });
}

function inProcessFetch(routes) {
    return async (url, options) => {
        const requestStream = Readable.from([Buffer.from(options.body)]);
        requestStream.method = options.method;
        requestStream.url = new URL(url).pathname;
        requestStream.headers = Object.fromEntries(new Headers(options.headers));
        const route = routes.find(candidate => { return candidate.matches(requestStream); });
        assert.ok(route);
        let status;
        let headers;
        let body;
        const sink = {
            get headersSent() { return status !== undefined; },
            writeHead(code, values) { status = code; headers = values; },
            end(text) { body = text; }
        };
        await route.handle(requestStream, sink);
        return new Response(body, { status, headers });
    };
}

function rejectedProposalClient(code) {
    const routes = historicalProposalRoutes({ token, targetIds: [targetId], async submitProposal() {
        throw Object.assign(new Error('Changed before commit'), { code });
    } });
    return historicalHttpClient({ baseUrl, token, fetch: inProcessFetch(routes) });
}

describe('canonical historical HTTP transport', () => {
    before(async () => {
        ({ historicalAdmissionRoutes, historicalProposalRoutes, historicalHttpClient } =
            await import('../../../src/infrastructure/http/edge/segmentHistoricalHttp.js'));
    });

    it('requires a bearer token and explicit assigned target IDs at configuration', () => {
        const work = { async admit() { throw new Error('unexpected admission'); } };
        assert.throws(() => { historicalAdmissionRoutes({ targetIds: [targetId], work }); }, TypeError);
        assert.throws(() => { historicalProposalRoutes({ token, targetIds: [], submitProposal() { return receipt; } }); }, TypeError);
        assert.throws(() => { historicalHttpClient({ baseUrl }); }, TypeError);
    });

    it('acknowledges admission only after the central worker durably admits the matching request', async () => {
        const entered = Promise.withResolvers();
        const durable = Promise.withResolvers();
        const work = { async admit(value) {
            entered.resolve(value);
            await durable.promise;
            return { request: value, route: 'central', status: 'pending' };
        } };
        const fetch = inProcessFetch(historicalAdmissionRoutes({ token, targetIds: [targetId], work }));
        const client = historicalHttpClient({ baseUrl, token, fetch });
        let answered = false;
        const sending = client.send(request).then(value => { answered = true; return value; });
        assert.deepEqual(await entered.promise, request);
        assert.equal(answered, false);
        durable.resolve();
        assert.deepEqual(await sending, { status: 'admitted', targetId, commandId: request.commandId });
    });

    it('never contacts either write port for missing auth, unassigned targets, or malformed input', async () => {
        const notCalled = () => { assert.fail('unexpected admission or proposal'); };
        const work = { admit: notCalled };
        const routes = [
            ...historicalAdmissionRoutes({ token, targetIds: [targetId], work }),
            ...historicalProposalRoutes({ token, targetIds: [targetId], submitProposal: notCalled })
        ];
        const post = inProcessFetch(routes);
        const admit = `${baseUrl}/v1/segment-state/history/admit`;
        const propose = `${baseUrl}/v1/segment-state/history/proposal`;
        const headers = { Authorization: `Bearer ${token}` };
        assert.equal((await post(admit, { method: 'POST', headers: {}, body: JSON.stringify(request) })).status, 403);
        assert.equal((await post(propose, { method: 'POST', headers: {}, body: JSON.stringify(command) })).status, 403);
        assert.equal((await post(admit, { method: 'POST', headers, body: JSON.stringify({ ...request, targetId: 'outside' }) })).status, 403);
        assert.equal((await post(propose, { method: 'POST', headers, body: JSON.stringify({ ...command, targetId: 'outside' }) })).status, 403);
        assert.equal((await post(admit, { method: 'POST', headers, body: '{' })).status, 400);
        assert.equal((await post(propose, { method: 'POST', headers, body: JSON.stringify({ ...command, writer: 'spoofed' }) })).status, 400);
    });

    it('returns the receipt produced by the edge authority callback', async () => {
        const commands = [];
        const routes = historicalProposalRoutes({ token, targetIds: [targetId], async submitProposal(value) {
            commands.push(value);
            return receipt;
        } });
        const client = historicalHttpClient({ baseUrl, token, fetch: inProcessFetch(routes) });
        assert.deepEqual(await client.submitProposal(command), receipt);
        assert.deepEqual(commands, [{ ...command, retire: [], markup: [], sourceRevisions: [] }]);
    });

    it('fails unavailable when the admission callback does not return a matching durable job', async () => {
        const work = { async admit(value) {
            return { request: { ...value, commandId: 'different-job' }, route: 'central', status: 'pending' };
        } };
        const fetch = inProcessFetch(historicalAdmissionRoutes({ token, targetIds: [targetId], work }));
        const client = historicalHttpClient({ baseUrl, token, fetch });
        await assert.rejects(client.send(request), { code: 'HISTORICAL_UNAVAILABLE' });
    });

    for (const code of ['STALE_TARGET', 'STALE_ENTITY', 'STALE_DEPENDENCY']) {
        it(`propagates the definitive ${code} for the matching proposal`, async () => {
            const client = rejectedProposalClient(code);
            await assert.rejects(client.submitProposal(command), { code });
        });
    }

    it('fails unavailable for a spoofed conflict or a response without matching durable acknowledgement', async () => {
        const replies = [
            response({ status: 'admitted', targetId, commandId: 'old' }),
            response({ status: 'admitted', targetId, commandId: request.commandId }, 202),
            response({ status: 'committed', targetId, commandId: command.commandId, receipt: { ...receipt, position: 6 } }),
            response({ targetId, commandId: 'old', error: { code: 'STALE_TARGET' } }, 409),
            response({ error: { code: 'HISTORICAL_UNAVAILABLE' } }, 503)
        ];
        const client = historicalHttpClient({ baseUrl, token, async fetch() { return replies.shift(); } });
        await assert.rejects(client.send(request), { code: 'HISTORICAL_UNAVAILABLE' });
        await assert.rejects(client.send(request), { code: 'HISTORICAL_UNAVAILABLE' });
        await assert.rejects(client.submitProposal(command), { code: 'HISTORICAL_UNAVAILABLE' });
        await assert.rejects(client.submitProposal(command), { code: 'HISTORICAL_UNAVAILABLE' });
        await assert.rejects(client.submitProposal(command), { code: 'HISTORICAL_UNAVAILABLE' });
    });

    it('keeps the commit outcome uncertain on timeout and honors a caller AbortSignal', async () => {
        const client = historicalHttpClient({ baseUrl, token, timeoutMs: 15, fetch(url, { signal }) {
            return new Promise((resolve, reject) => {
                signal.addEventListener('abort', () => { reject(signal.reason); }, { once: true });
            });
        } });
        await assert.rejects(client.submitProposal(command), { code: 'TIMEOUT' });
        const controller = new AbortController();
        const pending = client.submitProposal(command, { signal: controller.signal });
        controller.abort(new Error('worker stopped'));
        await assert.rejects(pending, /worker stopped/u);
    });
});
