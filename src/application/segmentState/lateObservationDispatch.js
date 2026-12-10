import { jsonDigest } from '../../infrastructure/replication/canonicalJSON.js';
import { parseHistoricalRequest } from './historicalWork.js';
import { commandError } from './segmentCommand.js';

async function dispatch(ports, observation, signal) {
    const { taskId, targetId, rulesVersion, store, source, contextFor, route, readTarget } = ports;
    const payload = { kind: 'classifier-late-observation', taskId, ...observation };
    const commandId = `late:${jsonDigest([taskId, observation.eventId])}`;
    const { request } = await store.prepareCommand({ targetId, commandId, payload }, async () => {
        const bounds = await contextFor(observation, { signal });
        const { revision } = await readTarget(targetId);
        return { request: parseHistoricalRequest({ ...bounds, targetId, commandId, requiredPosition: revision,
            rulesVersion, input: { payload } }) };
    });
    signal?.throwIfAborted();
    const decision = await route(request, { signal });
    if (decision.route !== 'central') {
        throw commandError('HISTORICAL_ROUTE_MISMATCH', 'A Supervisor-deferred observation requires central admission');
    }
    await source.delivered(taskId, observation.eventId);
}

/** Mark the source row only after durable admission. Retries reuse the original context and revision. */
export default function lateObservationDispatch(ports) {
    const { source, taskId, batchSize = 32 } = ports;
    if (!Number.isSafeInteger(batchSize) || batchSize < 1 || batchSize > 128) {
        throw new RangeError('Invalid late observation batch size');
    }
    return async function drain({ signal } = {}) {
        signal?.throwIfAborted();
        const pending = await source.pending(taskId, batchSize);
        for (const observation of pending) {
            signal?.throwIfAborted();
            // Preserve admission order within the plant target.
            // eslint-disable-next-line no-await-in-loop
            await dispatch(ports, observation, signal);
        }
        return pending.length;
    };
}
