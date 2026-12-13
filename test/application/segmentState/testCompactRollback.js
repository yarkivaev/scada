import assert from 'node:assert/strict';
import { canAdvanceStreamRecovery, parseStreamRecovery } from '../../../src/application/segmentState/streamRecoveryCheckpoint.js';

const source = { sourceId: 'north', incarnation: 'north-1', replayOffset: '0', nextOffset: '2', lastAppliedEventId: 'point-1' };
const compact = { kind: 'rabbitmq-stream-recovery-v1', generation: 4, rulesVersion: 'rules-1',
    warmupStart: 1000, watermark: 2000, sources: [source] };
const legacySource = { sourceId: source.sourceId, incarnation: source.incarnation, nextOffset: '3', lastAppliedEventId: 'point-2' };
const rolledBack = { ...compact, rollback: { sourcePosition: 3, observedThrough: 3000, sources: [legacySource] } };

describe('rollback from compact Stream recovery', function () {
    it('records the separate legacy position while retaining the original Stream checkpoint', function () {
        assert.deepEqual(parseStreamRecovery(rolledBack), rolledBack);
        assert.ok(canAdvanceStreamRecovery(compact, rolledBack));
        assert.ok(canAdvanceStreamRecovery(rolledBack, rolledBack));
    });

    it('rejects rewind, a different journal, or reactivation from the preserved compact checkpoint', function () {
        assert.equal(canAdvanceStreamRecovery(rolledBack, compact), false);
        assert.equal(canAdvanceStreamRecovery(compact, { ...rolledBack, watermark: 3000 }), false);
        const rewind = { ...rolledBack, rollback: { ...rolledBack.rollback, sources: [{ ...legacySource, nextOffset: '1' }] } };
        assert.equal(canAdvanceStreamRecovery(compact, rewind), false);
        const reissued = { ...rolledBack, rollback: { ...rolledBack.rollback, sources: [{ ...legacySource, incarnation: 'other' }] } };
        assert.equal(canAdvanceStreamRecovery(compact, reissued), false);
        const replaced = { ...rolledBack, rollback: { ...rolledBack.rollback, sources: [{ ...legacySource, lastAppliedEventId: 'different' }] } };
        assert.equal(canAdvanceStreamRecovery(rolledBack, replaced), false);
    });
});
