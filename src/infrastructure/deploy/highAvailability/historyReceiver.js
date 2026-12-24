import { setTimeout as pause } from 'node:timers/promises';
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

const retryableAdmission = new Set([
    'AMQP_UNROUTABLE', 'AMQP_DISCONNECTED', 'AMQP_BACKPRESSURE', 'AMQP_CONFIRM_TIMEOUT', 'AMQP_CONFIRM_FAILED'
]);

function admissionStatus() {
    let retrySince = null;
    let lastReported = 0;
    let lastConfirmed = null;
    return {
        retry(error) {
            const now = Date.now();
            retrySince ??= now;
            if (now - lastReported >= 30000) {
                lastReported = now;
                process.stderr.write(`Segment admission waiting for publisher: ${error.code ?? 'AMQP_CONNECT_FAILED'}\n`);
            }
        },
        confirmed() {
            lastConfirmed = Date.now();
            retrySince = null;
        },
        read(publisherReady) { return { publisherReady, retrySince, lastConfirmed }; }
    };
}

function orderedAdmission(admit, wait, onRetry) {
    let tail = Promise.resolve();
    async function apply(delivery) {
        const payload = delivery.content ? delivery.content.toString() : delivery;
        /* eslint-disable no-await-in-loop -- Keep subsequent deliveries behind the head until it is confirmed or fenced. */
        while (delivery.active()) {
            try { return await admit(payload); } catch (error) {
                if (!retryableAdmission.has(error.code)) { throw error; }
                onRetry?.(error);
                await wait();
            }
        }
        /* eslint-enable no-await-in-loop */
        return { applied: false };
    }
    return {
        accept(delivery) {
            const result = tail.then(() => { return apply(delivery); });
            tail = result.catch(() => { return undefined; });
            return result;
        }
    };
}

/** AMQP delivery adapter. A string payload is the same body the tests pass through. */
export function segmentCollector(epoch, publish, { retryUnroutable = false, enforceEpoch = false, onRetry, wait = () => { return pause(1000); } } = {}) {
    const admit = segmentAdmit(epoch, publish, { enforceEpoch });
    return retryUnroutable ? orderedAdmission(admit, wait, onRetry) : {
        accept(delivery) { return admit(delivery.content ? delivery.content.toString() : delivery); }
    };
}

function historyData(env, ports, history) {
    return (data, pool) => {
        const next = ports.sinkOptions?.stateData?.(data, pool) ?? data;
        return { ...next, history: history(pool, { retentionDays: Number(env.HISTORY_RETENTION_DAYS ?? 30) }) };
    };
}

async function startAdmission(outbound, predeclared, status) {
    try { await outbound.start(); } catch (error) {
        if (!predeclared) { throw error; }
        status.retry(error);
    }
}

/** Starts the admit consumer, then the history API. Pipelines cannot be turned back on here. */
export default async function runHistoryReceiver(env, { sinkOptions, history, destinationQueue, sourceQueue }, ports = {}) {
    const epoch = grantedEpoch(env.SUPERVISOR_WRITER_EPOCH);
    const sink = (ports.sinkFactory ?? supervisorSink)({ ...env, SINK_PIPELINES: 'false' }, { ...sinkOptions, ...ports.sinkOptions, stateData: historyData(env, ports, history) });
    const destination = env.SEGMENT_ADMIT_DESTINATION ?? destinationQueue;
    const predeclared = env.SEGMENT_ADMIT_PREDECLARED_TOPOLOGY === 'true';
    const enforceEpoch = env.SEGMENT_ADMIT_ENFORCE_EPOCH === 'true';
    const status = admissionStatus();
    const outbound = ports.outbound ?? segmentPublish(env.HISTORY_AMQP_URL, destination, { predeclared });
    const http = (ports.apiFactory ?? historyApi)(sink.dataAccess, {
        ...apiOptions(sink), ...(predeclared && { segmentAdmission: () => { return status.read(outbound.active?.() === true); } })
    });
    await startAdmission(outbound, predeclared, status);
    const source = (ports.sourceFactory ?? amqpSource)(env.HISTORY_AMQP_URL, env.SEGMENT_ADMIT_QUEUE ?? sourceQueue,
        segmentCollector(epoch, async (body) => { await outbound.write(body); status.confirmed(); },
            { retryUnroutable: predeclared, enforceEpoch, onRetry: status.retry }),
        { prefetch: 16, predeclared });
    await source.start();
    await sink.run(http);
    if (env.SINK_DB_PROFILE === 'central' && env.EXTERNAL_SEGMENT_PROJECTION === 'true') { return; }
    await abutSegments(sink.pool, silenceBudget(Number(env.SEGMENT_WINDOW || 15)));
}
