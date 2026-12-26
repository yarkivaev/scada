import { telemetryBatch } from '../../infrastructure/sync/telemetryBatch.js';

const limit = 256;

function interval(sourceId, incarnation, previousLast, records) {
    const first = records[0].position;
    const last = records.at(-1).position;
    return telemetryBatch({ sourceId, incarnation, previousLast, first, last, records,
        batchId: `${sourceId}/${incarnation}/${first}-${last}` });
}

function positionGroup(position, points, acceptsTopic) {
    if (!Array.isArray(points) || !points.length) { throw new Error('TELEMETRY_POSITION_EMPTY'); }
    if (points.length > limit) { throw new Error('TELEMETRY_POSITION_LIMIT'); }
    return points.map(({ topic, valueBits, observedAtUs }, ordinal) => {
        if (!acceptsTopic(topic)) { throw new Error('TELEMETRY_ROUTE'); }
        return { position, ordinal, topic, valueBits, observedAtUs };
    });
}

// The timer is for the active source only. Readers replay committed intervals,
// never regrouping them by local time. An uncertain commit poisons this writer.
function serialize(failed) {
    let tail = Promise.resolve();
    let stopped;
    return function enqueue(action) {
        const result = tail.then(() => {
            if (stopped) { throw stopped; }
            return action();
        });
        tail = result.catch(error => {
            if (!stopped) {
                stopped = error ?? new Error('TELEMETRY_STOPPED');
                failed(stopped);
            }
        });
        return result;
    };
}

function schedule(clock) {
    let token;
    function clear() {
        if (token) { clock.clearTimeout(token.timer); }
        token = undefined;
    }
    function arm(flush) {
        const current = {};
        token = current;
        current.timer = clock.setTimeout(() => {
            if (current === token) { void flush(() => { return current === token; }).catch(() => { return undefined; }); }
        }, 1000);
    }
    return { arm, clear };
}

// push() stages one whole source position. Only cursor() after a durable
// commit permits upstream acknowledgement. Start from the recovered journal
// head, including any commit whose reply was lost by the previous writer.
export default function telemetryIntervals({ acceptsTopic, sourceId, incarnation, previousLast, commit, failed, clock = globalThis }) {
    if (typeof acceptsTopic !== 'function') { throw new TypeError('Missing telemetry topic policy'); }
    if (previousLast !== null && (!Number.isSafeInteger(previousLast) || previousLast < 0)) { throw new Error('TELEMETRY_HEAD'); }
    let head = previousLast;
    let records = [];
    const timer = schedule(clock);
    const enqueue = serialize(error => { timer.clear(); failed(error); });
    function advance(batch) {
        head = batch.last;
        records = [];
        return head;
    }
    async function persist() {
        if (!records.length) { return head; }
        timer.clear();
        const batch = interval(sourceId, incarnation, head, records);
        await commit(batch);
        return advance(batch);
    }
    function flush() { return enqueue(persist); }
    async function stage(position, points) {
        const group = positionGroup(position, points, acceptsTopic);
        interval(sourceId, incarnation, records.at(-1)?.position ?? head, group);
        if (records.length + group.length > limit) { await persist(); }
        if (!records.length) { timer.arm(valid => { return enqueue(() => { return valid() ? persist() : head; }); }); }
        records.push(...group);
        if (records.length === limit) { return persist(); }
        return head;
    }
    return { push(position, points) { return enqueue(() => { return stage(position, points); }); }, flush, cursor() { return head; } };
}
