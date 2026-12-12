/* eslint-disable no-await-in-loop -- These integration fixtures poll sequentially for external readiness. */
import assert from 'node:assert/strict';
import http from 'node:http';
import lokiSource from '../../../src/infrastructure/streams/lokiSource.js';

function payload(lines) {
    return { status: 'success', data: { resultType: 'streams', result: [{ values: lines.map((line, index) => {
        return [String(100000000 + index), line];
    }) }] } };
}
async function serverFor(handler) {
    const server = http.createServer(handler);
    await new Promise((resolve) => { server.listen(0, '127.0.0.1', resolve); });
    return { url: `http://127.0.0.1:${server.address().port}`, async stop() {
        server.closeAllConnections();
        await new Promise((resolve) => { server.close(resolve); });
    } };
}
async function until(check) {
    const end = Date.now() + 500;
    while (!check() && Date.now() < end) { await new Promise((resolve) => { setTimeout(resolve, 5); }); }
    assert.ok(check(), 'condition reached before deadline');
}

describe('Loki bounded reads', function () {
    it('rejects saturated pages without delivering partial rows or advancing the cursor', async function () {
        const starts = [];
        const accepted = [];
        const errors = [];
        let now = 100;
        const server = await serverFor((request, response) => {
            starts.push(new URL(request.url, 'http://localhost').searchParams.get('start'));
            now += 100;
            response.end(JSON.stringify(payload(['first', 'second'])));
        });
        const source = lokiSource(server.url, '{}', 0.01, { accept(record) { accepted.push(record); } }, { millis() { return now; } },
            { pageLimit: 2, queryLagMs: 0, onError(error) { errors.push(error); } });
        try {
            await source.start();
            await until(() => { return starts.length >= 3; });
            assert.equal(accepted.length, 0);
            assert.ok(errors.length >= 2);
            assert.deepEqual([...new Set(starts)], ['100000000']);
        } finally { await server.stop(); await source.stop(); }
    });
    async function visibilityFixture(ticks) {
        const received = [];
        const windows = [];
        const timestamp = 1030000000n;
        let now = 1000;
        const visibleAt = 1110;
        const server = await serverFor((request, response) => {
            const params = new URL(request.url, 'http://localhost').searchParams;
            const start = BigInt(params.get('start'));
            const end = BigInt(params.get('end'));
            const visible = now >= visibleAt;
            windows.push({ start, end, visible });
            now = ticks[windows.length - 1] ?? now;
            // Loki includes the lower bound and excludes the upper bound.
            const rows = visible && timestamp >= start && timestamp < end ? [[String(timestamp), 'late visibility']] : [];
            response.end(JSON.stringify({ status: 'success', data: { resultType: 'streams',
                result: rows.length ? [{ values: rows }] : [] } }));
        });
        const source = lokiSource(server.url, '{}', 0.02, { accept(record) { received.push(record); } },
            { millis() { return now; } }, { queryLagMs: 100 });
        try {
            await source.start();
            // The serial poller starts the next query only after accepting the previous response.
            await until(() => { return windows.length >= ticks.length + 1; });
            return { received, windows, timestamp };
        } finally { await source.stop(); await server.stop(); }
    }

    it('queries behind ingestion visibility so an initially invisible log is not skipped', async function () {
        const {received, windows, timestamp} = await visibilityFixture([1080, 1100, 1140, 1160]);
        assert.equal(windows[0].visible, false);
        assert(windows.some(({start, end, visible}) => { return visible && start < timestamp && timestamp < end; }));
        assert.deepEqual(received, [{ ts: 1030, line: 'late visibility' }]);
    });

    it('accepts a log on a shared window boundary exactly once', async function () {
        const {received, windows, timestamp} = await visibilityFixture([1130, 1150, 1170, 1190]);
        assert(windows.some(({end}) => { return end === timestamp; }));
        assert(windows.some(({start}) => { return start === timestamp; }));
        assert.deepEqual(received, [{ ts: 1030, line: 'late visibility' }]);
    });
    it('rejects oversized response bodies before delivery', async function () {
        const accepted = [];
        const errors = [];
        const server = await serverFor((request, response) => { response.end(JSON.stringify(payload(['x'.repeat(2048)]))); });
        const source = lokiSource(server.url, '{}', 0.01, { accept(record) { accepted.push(record); } }, { millis() { return 100; } },
            { maxResponseBytes: 128, onError(error) { errors.push(error); } });
        try {
            await source.start();
            await new Promise((resolve) => { setTimeout(resolve, 80); });
            assert.equal(accepted.length, 0);
            assert.match(errors[0]?.message ?? '', /capacity/u);
        } finally { await server.stop(); await source.stop(); }
    });
    it('aborts an unresponsive HTTP request at the read deadline', async function () {
        let closed = false;
        const server = await serverFor((request) => { request.on('close', () => { closed = true; }); });
        const source = lokiSource(server.url, '{}', 0.01, { accept() {} }, { millis() { return 100; } }, { requestTimeoutMs: 30 });
        try {
            await source.start();
            await until(() => { return closed; });
        } finally { await server.stop(); await source.stop(); }
    });
    it('cancels active HTTP reads when the source stops', async function () {
        let received = false;
        let closed = false;
        const server = await serverFor((request) => { received = true; request.on('close', () => { closed = true; }); });
        const source = lokiSource(server.url, '{}', 0.01, { accept() {} }, { millis() { return 100; } });
        try {
            await source.start();
            await until(() => { return received; });
            const stopping = source.stop();
            await until(() => { return closed; });
            await stopping;
        } finally { await server.stop(); await source.stop(); }
    });
});
