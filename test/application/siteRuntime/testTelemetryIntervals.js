import { measurementPage, verifiedWindow } from '../../../src/application/siteRuntime/measurementRecovery.js';
import { checkpointProof } from '../../../src/application/siteRuntime/telemetryStandby.js';
import { signedEntry } from '@yarkivaev/scada/segment-state';
import { generateKeyPairSync } from 'node:crypto';
import assert from 'node:assert/strict';
import { packTelemetry as packed, recoverTelemetry as measurementRecovery, telemetryIntervals } from '@yarkivaev/scada/site/runtime';

const point = { topic: 'sample.temperature', observedAtUs: 1700000000000001, valueBits: '8000000000000000' };
function build(overrides = {}) {
    const timers = new Map();
    const commits = [];
    const errors = [];
    const clock = { setTimeout(callback, ms) { timers.set(callback, ms); return callback; },
        clearTimeout(callback) { timers.delete(callback); } };
    const writer = telemetryIntervals({ acceptsTopic(topic) { return topic === point.topic; }, sourceId: 'station', incarnation: 'v1', previousLast: null, clock,
        commit(batch) { commits.push(batch); }, failed(error) { errors.push(error); }, ...overrides });
    return { writer, timers, commits, errors };
}

describe('Edge online interval formation', () => {
    it('checks the UTF-8 size even for highly compressible online records', () => {
        const row = { records: [{ topic: '' }] };
        const room = 4190208 - Buffer.byteLength(JSON.stringify(row));
        row.records[0].topic = 'я'.repeat(Math.floor(room / 2)) + 'x'.repeat(room % 2);
        assert(packed(row));
        row.records[0].topic += 'x';
        assert.throws(() => { packed(row); }, /Invalid telemetry journal/u);
    });
    it('seals the exact position group one second after the first point even on an idle link', async () => {
        const { writer, timers, commits } = build();
        assert.equal(await writer.push(0, [point]), null);
        const [fire] = timers.keys();
        assert.equal(timers.get(fire), 1000);
        await writer.push(3, [point, point]);
        assert.deepEqual([...timers.keys()], [fire]);
        fire();
        await new Promise(resolve => { setImmediate(resolve); });
        assert.equal(writer.cursor(), 3);
        assert.equal(commits.length, 1);
        assert.deepEqual(commits[0].records.map(p => { return [p.position, p.ordinal]; }), [[0, 0], [3, 0], [3, 1]]);
        assert.equal(timers.size, 0);
    });
    it('rolls over before a complete position, ignores an expired timer and flushes at exactly 256', async () => {
        const { writer, timers, commits } = build();
        await writer.push(9, Array(255).fill(point));
        const [fire] = timers.keys();
        await writer.push(11, [point, point]);
        fire();
        assert.equal(await writer.push(12, Array(254).fill(point)), 12);
        assert.deepEqual(commits.map(b => { return [b.previousLast, b.batchId, b.records.length]; }),
            [[null, 'station/v1/9-9', 255], [9, 'station/v1/11-12', 256]]);
        assert.equal(timers.size, 0);
    });
    it('fences an uncertain writer and resumes from the actual persisted head after restart', async () => {
        let durable;
        const { writer, errors } = build({ commit(batch) { durable = batch; throw new Error('reply lost'); } });
        await writer.push(0, [point]);
        await assert.rejects(writer.flush(), /reply lost/u);
        await assert.rejects(writer.push(1, [point]), /reply lost/u);
        assert.equal(errors.length, 1);
        assert.equal(writer.cursor(), null);
        const next = build({ previousLast: durable.last });
        await next.writer.push(3, [point]);
        await next.writer.flush();
        assert.equal(next.commits[0].previousLast, 0);
        assert.equal(next.commits[0].first, 3);
    });
    it('requires a topic policy and rejects a whole position before staging unowned points', async () => {
        assert.throws(() => { build({ acceptsTopic: undefined }); }, /topic policy/u);
        const { writer, commits } = build();
        await assert.rejects(writer.push(4, [point, { ...point, topic: 'other' }]), /TELEMETRY_ROUTE/u);
        assert.deepEqual(commits, []);
        assert.equal(writer.cursor(), null);
    });
    it('stops at an oversized position and does not split it or skip to later data', async () => {
        const { writer, commits } = build({ previousLast: 3 });
        await assert.rejects(writer.push(4, Array(257).fill(point)), /TELEMETRY_POSITION_LIMIT/u);
        await assert.rejects(writer.push(5, [point]), /TELEMETRY_POSITION_LIMIT/u);
        assert.equal(writer.cursor(), 3);
        assert.deepEqual(commits, []);
    });
});

describe('Signed measurement startup range', () => {
    const stream = 'demo.online.fixture';
    const targetId = 'sample/v1';
    const { publicKey, privateKey } = generateKeyPairSync('ed25519');
    const trusted = new Map([['source', { role: 'reader', publicKey, targets: [targetId] }]]);
    function message(offset, override) {
        const body = signedEntry(stream, { id: 'source', privateKey }, { targetId, type: 'barrier' });
        return { properties: { headers: { 'x-stream-offset': offset } },
            content: Buffer.from(JSON.stringify({ ...body, ...override })) };
    }
    it('requires an exact starting offset on both cold and restored indexes', () => {
        const page = [message(0), message(3)];
        assert.deepEqual(measurementPage(page, stream, trusted, true, null).map(row => { return row.offset; }), [0, 3]);
        assert.equal(measurementPage(page, stream, trusted, true, 0).length, 2);
        assert.throws(() => { measurementPage(page.slice(1), stream, trusted, true, null); });
        assert.throws(() => { measurementPage(page.slice(1), stream, trusted, true, 2); });
    });
    it('rejects reordered, oversized and unauthenticated pages before applying them', () => {
        assert.throws(() => { measurementPage([message(5), message(4)], stream, trusted, false, 2); });
        assert.throws(() => { measurementPage([message(5), message(5)], stream, trusted, false, 2); });
        assert.throws(() => { measurementPage([message(5, { signature: '' })], stream, trusted, false, 2); });
        assert.throws(() => { measurementPage(Array.from({ length: 17 }, (unused, i) => { return message(i); }), stream, trusted, true, null); });
    });
    it('checks order and signatures across all four verification groups', () => {
        const page = Array.from({ length: 64 }, (unused, i) => { return message(i * 3); });
        assert.equal(verifiedWindow(page, stream, trusted, true, 0).at(-1).offset, 189);
        assert.throws(() => { verifiedWindow([...page, message(190)], stream, trusted, true, 0); });
        page[16] = message(45);
        assert.throws(() => { verifiedWindow(page, stream, trusted, true, 0); });
        page[16] = message(48, { signature: '' });
        assert.throws(() => { verifiedWindow(page, stream, trusted, true, 0); });
    });
    it('leaves an oversized window unacknowledged and resumes with small credit', async () => {
        const seen = [];
        const replica = { cursor() { return 3; }, restore(page) {
            assert.equal(page[0].offset, 3);
            seen.push('restore');
        } };
        const connection = { createChannel() {
            const large = !seen.length;
            return {
                on() { return this; }, prefetch(size) { seen.push(size); },
                consume(name, receive, options) {
                    assert.equal(options.arguments['x-stream-offset'], 3);
                    if (large) {
                        const data = Buffer.alloc(3 * 1024 * 1024);
                        for (let i = 0; i < 3; i += 1) { receive({ content: data }); }
                    } else { receive(message(3)); }
                },
                ack() { seen.push('ack'); },
                close() { seen.push('close'); }
            };
        } };
        await measurementRecovery(connection, { stream, trusted, replica });
        assert.deepEqual(seen, [64, 'close', 16, 'restore', 'ack', 'close']);
    });
    it('splits a broker burst beyond credit without losing or acknowledging its tail early', async () => {
        const sent = Array.from({ length: 257 }, (unused, i) => { return message(i); });
        let cursor = null;
        const saved = [];
        const ack = [];
        const replica = { cursor: () => { return cursor; }, restore(entries) {
            for (const { offset } of entries) {
                if (offset !== cursor) { saved.push(offset); }
                cursor = offset;
            }
        } };
        const starts = [];
        const connection = { createChannel() {
            return {
                on() { return this; }, prefetch(credit) { assert.equal(credit, 64); },
                consume(name, receive, options) {
                    const start = options.arguments['x-stream-offset'];
                    starts.push(start);
                    sent.slice(start === 'first' ? 0 : start).forEach(receive);
                },
                ack(msg, multiple) {
                    assert.equal(multiple, true);
                    assert.equal(msg, sent[cursor]);
                    ack.push(cursor);
                },
                close() {}
            };
        } };
        await measurementRecovery(connection, { stream, trusted, replica });
        assert.deepEqual(starts, ['first', 63]);
        assert.deepEqual(ack, [63, 126, 190, 254, 256]);
        assert.deepEqual(saved, sent.map((unused, i) => { return i; }));
    });
});

describe('Saved source boundaries', () => {
    it('rejects missing history, foreign owners and altered intervals before opening a standby', async () => {
        const owner = { revision: '3', worker: 'primary' };
        const sources = [0, 7, 11, 14, 33].map(offset => {
            const row = { offset, ...owner, digest: 'original' };
            return { sourceId: `station${offset}`, incarnation: 'v1',
                db: { prepare() { return { get() { return row; } }; } } };
        });
        const proof = checkpointProof(sources);
        const entries = [0, 7, 11, 14, 33].map(offset => {
            return { offset, role: 'collector', entry: { type: 'interval', targetId: `station${offset}/v1`, owner } };
        });
        const receipt = () => { return { digest: 'original' }; };
        assert.throws(() => { proof.verify(entries, () => { return { digest: 'changed' }; }); }, { code: 'CHECKPOINT_DIGEST' });
        assert.throws(() => { proof.verify([{ ...entries[0], entry: { ...entries[0].entry, owner: { ...owner, revision: '4' } } }], receipt); },
            { code: 'CHECKPOINT_OWNER' });
        proof.verify(entries.slice(1), receipt);
        assert.throws(() => { proof.complete(); }, { code: 'CHECKPOINT_GAP' });
        proof.verify(entries.slice(0, 1), receipt);
        proof.complete();
    });
});
