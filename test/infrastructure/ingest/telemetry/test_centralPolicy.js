import assert from 'node:assert/strict';
import centralPolicy from '../../../../src/infrastructure/ingest/telemetry/centralPolicy.js';
import { centralTelemetryValues } from '../../../../src/infrastructure/deploy/centralTelemetry.js';

describe('central telemetry policy', function() {
    it('takes archive admission from the installed telemetry store and applies server overrides', function() {
        const document = {
            profiles: { shared: { modules: { telemetry_store: { enabled: true, policy: { default: { compactWindowMs: 1000 } } } } } },
            servers: [{ id: 'warehouse', profile: { id: 'shared', modules: {
                telemetry_store: { policy: { default: { compactWindowMs: 0 } } }
            } } }]
        };
        assert.equal(centralTelemetryValues(document).default.compactWindowMs, 0);
    });

    it('freezes a positive gap threshold independently of the compact window',()=>{
        const policy=centralPolicy({default:{maxGapMs:300},topics:[{topic:'slow',maxGapMs:5000}]});
        assert.equal(policy.forTopic('fast').maxGapMs,300);
        assert.equal(policy.forTopic('slow').maxGapMs,5000);
        assert.equal(centralPolicy({}).forTopic('default').maxGapMs,30000);
        for(const maxGapMs of [0,-1,0.5,null,Infinity,Number.MAX_SAFE_INTEGER+1]){
            assert.throws(()=>{return centralPolicy({default:{maxGapMs}})},/policy/iu);
        }
    });

    it('uses a bounded ordered queue and native archive defaults', function() {
        const policy = centralPolicy({ enabled: true });
        assert.deepEqual(policy.forTopic('a'), { compactWindowMs: 60000, historyWindowMs: 604800000, maxHistoryAgeMs: 2592000000, futureSkewMs: 300000, maxGapMs: 30000 });
        assert.equal(policy.queue, 'scada.telemetry.canonical');
        assert.equal(policy.queueMaxBytes, 1073741824);
        assert.equal(policy.maxPendingBatches, 100000);
    });
    it('applies exact topic overrides without changing other topics', function() {
        const policy = centralPolicy({ enabled: true, topics: [{ topic: 'a', compactWindowMs: 1000 }] });
        assert.equal(policy.forTopic('a').compactWindowMs, 1000);
        assert.equal(policy.forTopic('a/b').compactWindowMs, 60000);
    });
    it('inherits complete topic policies and permits compaction off', function() {
        const policy = centralPolicy({ default: { compactWindowMs: 0, historyWindowMs: 1, maxHistoryAgeMs: 2, futureSkewMs: 0 }, topics: [{ topic: 'a', maxHistoryAgeMs: 3 }] });
        assert.deepEqual(policy.forTopic('a'), { compactWindowMs: 0, historyWindowMs: 1, maxHistoryAgeMs: 3, futureSkewMs: 0, maxGapMs: 30000 });
    });
    it('rejects unsafe settings and contradictory duplicate topics', function() {
        for (const config of [
            { enabled: true, default: { compactWindowMs: -1 } },
            { enabled: true, default: { deduplicate: false } },
            ...[3600001, Number.MAX_SAFE_INTEGER + 1, -1, 0.5].map((compactWindowMs) => {return { default: { compactWindowMs } }}),
            ...['historyWindowMs', 'maxHistoryAgeMs'].flatMap((key) => {return [0, -1, 59999].map((value) => {return { default: { [key]: value } }})}),
            { default: { futureSkewMs: -1 } },
            ...['compactWindowMs', 'historyWindowMs', 'maxHistoryAgeMs', 'futureSkewMs'].map((key) => {return { default: { [key]: null } }}),
            { default: { thinWindowMs: 0 } },
            { enabled: true, topics: [{ topic: 'a' }, { topic: 'a' }] },
            { enabled: true, maxPendingRecords: 0 },
            { enabled: true, maxPendingBatches: 0 },
            { enabled: true, queue: 'amq.reserved' },
            { enabled: true, queue: 'a b' },
            { enabled: true, flushIntervalMs: 2147483648 },
            { enabled: true, topics: [{ topic: 'a/#' }] },
            { enabled: true, default: { topic: 'ignored' } },
            { enabled: true, unknown: 1 }
        ]) { assert.throws(() => { centralPolicy(config); }, /policy|dedup|window|pending|topic/iu); }
    });
});
