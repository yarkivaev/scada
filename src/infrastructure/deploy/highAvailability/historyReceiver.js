import runRetention from '../../ingest/db/runRetention.js';
import supervisorSink from '../../../application/supervisorSink.js';
import historyApi from './historyWatermark.js';
import amqpSource from '../../streams/amqpSource.js';
import segmentAdmit, { grantedEpoch } from './segmentAdmit.js';
import segmentPublish from './segmentPublish.js';
import abutSegments from '../../ingest/sinks/abutSegments.js';
import silenceBudget from '../../../domain/segment/silenceBudget.js';

function apiOptions(sink) {
    return {
        port: sink.apiPort, token: sink.apiToken, metricsEnabled: sink.metricsEnabled,
        retentionEnabled: sink.retentionEnabled, retentionDays: sink.retentionDays,
        requestTimeoutMs: sink.requestTimeoutMs, pool: sink.pool, runRetention, health: sink.health
    };
}

/** AMQP delivery adapter. A string payload is the same body the tests pass through. */
export function segmentCollector(epoch, publish) {
    const admit = segmentAdmit(epoch, publish);
    return {
        accept(delivery) {
            const payload = delivery.content ? delivery.content.toString() : delivery;
            return admit(payload);
        }
    };
}

function historyData(env, ports, history) {
    return (data, pool) => {
        const next = ports.sinkOptions?.stateData?.(data, pool) ?? data;
        return { ...next, history: history(pool, { retentionDays: Number(env.HISTORY_RETENTION_DAYS ?? 30) }) };
    };
}

/** Starts the admit consumer, then the history API. Pipelines cannot be turned back on here. */
export default async function runHistoryReceiver(env, { sinkOptions, history, destinationQueue, sourceQueue }, ports = {}) {
    const epoch = grantedEpoch(env.SUPERVISOR_WRITER_EPOCH);
    const sink = (ports.sinkFactory ?? supervisorSink)({ ...env, SINK_PIPELINES: 'false' }, { ...sinkOptions, ...ports.sinkOptions, stateData: historyData(env, ports, history) });
    const http = (ports.apiFactory ?? historyApi)(sink.dataAccess, apiOptions(sink));
    const destination = env.SEGMENT_ADMIT_DESTINATION ?? destinationQueue;
    const predeclared = env.SEGMENT_ADMIT_PREDECLARED_TOPOLOGY === 'true';
    const outbound = ports.outbound ?? segmentPublish(env.HISTORY_AMQP_URL, destination, { predeclared });
    await outbound.start();
    const source = (ports.sourceFactory ?? amqpSource)(env.HISTORY_AMQP_URL, env.SEGMENT_ADMIT_QUEUE ?? sourceQueue,
        segmentCollector(epoch, (body) => { return outbound.write(body); }), { prefetch: 16, predeclared });
    await source.start();
    await sink.run(http);
    await abutSegments(sink.pool, silenceBudget(Number(env.SEGMENT_WINDOW || 15)));
}
