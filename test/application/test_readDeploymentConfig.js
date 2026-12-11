import assert from 'node:assert/strict';
import supervisorSink, { readDeploymentConfig } from '../../src/application/supervisorSink.js';

describe('readDeploymentConfig', function() {
    it('reads a bounded STOMP window and opt-in dead lettering', function() {
        const config = readDeploymentConfig({ STOMP_PREFETCH: '128', SEGMENTS_DEAD_LETTER_ENABLED: 'true' });
        assert.equal(config.pipeline.prefetch, 128);
        assert.equal(config.pipeline.deadLetter, true);
        assert.throws(() => {return readDeploymentConfig({ STOMP_PREFETCH: '0' })}, /STOMP_PREFETCH/u);
    });

    it('external collector mode overrides legacy pipeline opt-in', function () {
        const config = readDeploymentConfig({ COLLECTOR_MODE: 'external', SINK_PIPELINES: 'true', RETENTION_ENABLED: 'true' });
        assert.equal(config.pipelines, false);
        assert.equal(config.retentionEnabled, true);
    });

    it('constructs an external HTTP sink without any broker configuration', async function () {
        const sink = supervisorSink({ COLLECTOR_MODE: 'external', POSTGRES_URL: 'postgresql://127.0.0.1:1/unused' });
        await sink.pool.end();
    });

    it('keeps the segment pipelines when SINK_PIPELINES is absent', function() {
        const broker = `stomp://broker-${Math.random().toString(36).slice(2)}:61613`;
        assert.equal(
            readDeploymentConfig({ STOMP_URL: broker }).pipelines,
            true,
            'absent SINK_PIPELINES disabled the segment pipelines'
        );
    });

    it('stops the segment pipelines when SINK_PIPELINES is false', function() {
        const broker = `stomp://broker-${Math.random().toString(36).slice(2)}:61613`;
        assert.equal(
            readDeploymentConfig({ STOMP_URL: broker, SINK_PIPELINES: 'false' }).pipelines,
            false,
            'SINK_PIPELINES=false left the segment pipelines enabled'
        );
    });
});

it('passes explicit finite STOMP execution and cleanup deadlines', () => {
    const config = readDeploymentConfig({ STOMP_ACCEPT_TIMEOUT_MS: '500', STOMP_STOP_TIMEOUT_MS: '1000' });
    assert.equal(config.pipeline.acceptTimeoutMs, 500);
    assert.equal(config.pipeline.stopTimeoutMs, 1000);
    for (const value of ['0', '-1', 'NaN', 'Infinity']) {
        assert.throws(() => {return readDeploymentConfig({ STOMP_ACCEPT_TIMEOUT_MS: value })}, /STOMP_ACCEPT_TIMEOUT_MS/u);
    }
});

it('makes startup history repair an explicit boolean while preserving existing deployments by default',()=>{
    assert.equal(readDeploymentConfig({}).pipeline.repairHistoryOnStart,true);
    assert.equal(readDeploymentConfig({SEGMENT_REPAIR_HISTORY_ON_START:'true'}).pipeline.repairHistoryOnStart,true);
    assert.equal(readDeploymentConfig({SEGMENT_REPAIR_HISTORY_ON_START:'false'}).pipeline.repairHistoryOnStart,false);
    for(const value of ['', 'FALSE', '0', false, null]){
        assert.throws(()=>{return readDeploymentConfig({SEGMENT_REPAIR_HISTORY_ON_START:value})},/SEGMENT_REPAIR_HISTORY_ON_START/u);
    }
});

it('activates overlap repair only for explicitly selected machine ids', () => {
    assert.equal(readDeploymentConfig({}).pipeline.phaseRepairMachines, undefined);
    const config = readDeploymentConfig({ SEGMENT_PHASE_REPAIR_MACHINES: '["line-a","line-b"]' });
    assert.deepEqual(config.pipeline.phaseRepairMachines, ['line-a', 'line-b']);
});

it('requires all three distinct named queues in controller-managed STOMP mode', () => {
    const managed = {
        STOMP_PREDECLARED_TOPOLOGY: 'true',
        SEGMENTS_STOMP_DESTINATION: '/amq/queue/segments',
        DECISIONS_STOMP_DESTINATION: '/amq/queue/decisions',
        ALERTS_STOMP_DESTINATION: '/amq/queue/alerts'
    };
    const pipeline = readDeploymentConfig(managed).pipeline;
    assert.equal(pipeline.decisionsDestination, managed.DECISIONS_STOMP_DESTINATION);
    assert.equal(pipeline.alertsDestination, managed.ALERTS_STOMP_DESTINATION);
    for (const name of ['SEGMENTS_STOMP_DESTINATION', 'DECISIONS_STOMP_DESTINATION', 'ALERTS_STOMP_DESTINATION']) {
        for (const value of [undefined, '/queue/legacy', '/amq/queue/']) {
            assert.throws(() => {return readDeploymentConfig({ ...managed, [name]: value })}, new RegExp(name, 'u'));
        }
    }
    assert.throws(() => {return readDeploymentConfig({ ...managed, ALERTS_STOMP_DESTINATION: managed.DECISIONS_STOMP_DESTINATION })}, /distinct/u);
});

it('allows a segment-only sink with a single predeclared queue', () => {
    const env = {
        SINK_PIPELINES: 'segments',
        STOMP_PREDECLARED_TOPOLOGY: 'true',
        SEGMENTS_STOMP_DESTINATION: '/amq/queue/segments'
    };
    const config = readDeploymentConfig(env);
    assert.equal(config.pipelines, true);
    assert.equal(config.segmentsOnly, true);
    assert.equal(config.pipeline.segmentsDestination, env.SEGMENTS_STOMP_DESTINATION);
    assert.equal(readDeploymentConfig({ ...env, COLLECTOR_MODE: 'external' }).pipelines, false);
    assert.equal(readDeploymentConfig({}).segmentsOnly, false);
    assert.throws(() => {return readDeploymentConfig({ ...env, SEGMENTS_STOMP_DESTINATION: '/queue/segments' })},
        /SEGMENTS_STOMP_DESTINATION/u);
});
