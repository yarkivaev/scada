import assert from 'node:assert/strict';
import { decodeSegmentBody } from '../../../../src/infrastructure/ingest/codecs/segmentCodec.js';
import fencedSegments from '../../../../src/infrastructure/ingest/sinks/fencedSegments.js';

const message = { type: 'segment', machine: 'oven', name: 'active', start: 1000, end: 2000, duration: 0,
    segmentId: 'f36913b8-7dc4-4d8c-96cf-269af6ecc462', revision: 2, targetRevision: 19 };

describe('worker phase projection', function() {
    it('rejects incomplete or malformed identities before admission', function() {
        for (const bad of [{ segmentId: 'wrong' }, { revision: 0 }, { targetRevision: undefined }]) {
            assert.throws(() => { return decodeSegmentBody({ ...message, ...bad }); }, /worker segment identity/u);
        }
    });
    it('uses one transaction for UUID and phase, suppressing replay before legacy folding', async function() {
        const record = decodeSegmentBody(message);
        let written = 0;
        let projected = 0;
        const runner = { async query(sql, values) {
            if (sql.includes('INSERT INTO segment_worker_projection')) {
                assert.deepEqual(values.slice(2,5), [message.segmentId,2,19]);
                projected += 1;
                return { rowCount: projected === 1 ? 1 : 0 };
            }
            assert.match(sql, /advisory_xact_lock/u);
            return {};
        } };
        const sink = { async accept(row, client) {
            assert.equal(row, record);
            assert.equal(client, runner);
            written += 1;
        } };
        await fencedSegments(null, sink, {}).dispatch.acceptMany([record, record], runner);
        assert.equal(written, 1);
        assert.equal(projected, 2);
    });
});
