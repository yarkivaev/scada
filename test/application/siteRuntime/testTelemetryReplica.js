import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { packTelemetry, telemetryReplica, telemetryStreamProof, validateTelemetryBootstrap } from '@yarkivaev/scada/site/runtime';
import { telemetryReceipt } from '@yarkivaev/scada/streams';

const owner = { worker: 'reader-a', revision: '3' };
const stream = 'demonstration.raw';
const targetId = 'pump/v1';
const point = { topic: 'line.temperature', observedAtUs: 1700000000000000, valueBits: '4000000000000000' };
const batch = { sourceId: 'pump', incarnation: 'v1', previousLast: null, batchId: 'pump/v1/2-4',
    first: 2, last: 4, records: [2, 4].map(position => { return { ...point, position, ordinal: 0 }; }) };
const claim = { stream, targetId, type: 'claim', owner };
const interval = { stream, targetId, type: 'interval', owner, body: packTelemetry(batch) };

describe('Telemetry journal projection', () => {
    let db;
    let sources;
    let replica;
    beforeEach(() => {
        db = new Database(':memory:');
        sources = [{ db, sourceId: 'pump', incarnation: 'v1', policy: 'first', topics: [point.topic], requireOwner: true }];
        replica = telemetryReplica(stream, sources);
    });
    afterEach(() => { db.close(); });

    it('checks owner revisions, exact replay boundaries and delivery receipts across reopen', () => {
        assert.equal(replica.apply(0, claim, 'collector'), 'OWNED');
        assert.equal(replica.apply(1, { ...interval, owner: { ...owner, revision: '2' } }, 'collector'), 'STALE');
        assert.equal(replica.anchor(targetId), null);
        const receipt = telemetryReceipt(batch);
        assert.deepEqual(replica.apply(2, interval, 'collector'), receipt);
        assert.equal(replica.apply(2, interval, 'collector'), 'REPLAY');
        const reopened = telemetryReplica(stream, sources);
        assert.deepEqual(reopened.anchor(targetId), batch.records.at(-1));
        assert.deepEqual(reopened.replay(targetId, null), batch);
        assert.throws(() => { reopened.replay(targetId, 2); });
        const confirm = { stream, targetId, type: 'confirm', receipt };
        assert.equal(reopened.apply(3, { ...confirm, receipt: { ...receipt, last: 2 } }, 'delivery'), 'DENIED');
        assert.equal(reopened.apply(4, confirm, 'delivery'), 'CONFIRMED');
        assert.equal(reopened.index(targetId).next(), null);
    });

    it('proves a signed prefix at its own offset before the remaining page advances the head', async () => {
        const receiptsSha256 = createHash('sha256').update(telemetryReceipt(batch).digest, 'ascii').digest('hex');
        const pump = { incarnation: 'v1', position: 4, offset: 2, ...owner, receiptsSha256 };
        const memory = { bootstrap: 'stream', stream, createdAtMs: Date.now(), items: { pump } };
        validateTelemetryBootstrap({ stream, sources }, memory);
        const proof = telemetryStreamProof(sources, memory, replica);
        const barrier = { stream, targetId, type: 'barrier' };
        await proof.apply([{ offset: 0, entry: claim, role: 'collector' }, { offset: 2, entry: interval, role: 'collector' },
            { offset: 5, entry: barrier, role: 'reader' }], () => {});
        proof.complete();
        assert.equal(replica.cursor(), 5);
    });
});
