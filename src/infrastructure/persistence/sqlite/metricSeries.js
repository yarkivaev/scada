import { micros } from '../clickhouse/rowBinary.js';

function instant(value) {
    const time = Number(micros(value));
    if (!Number.isSafeInteger(time)) { throw new Error('Invalid query timestamp'); }
    return time;
}
function sample({ observedAtUs, valueBits }) {
    return { ts: new Date(Math.floor(observedAtUs / 1000)), value: Buffer.from(valueBits, 'hex').readDoubleBE() };
}

function levels(index, topic, start, end, rises) {
    const from = instant(start);
    const through = instant(end);
    const prior = index.before(topic, from);
    const result = [];
    let last = prior && sample(prior).value;
    if (prior && !rises) { result.push({ ts: new Date(Math.floor(from / 1000)), value: last }); }
    for (const point of index.range(topic, from, through)) {
        const { ts, value } = sample(point);
        if (rises && last === 0 && value === 1 && point.observedAtUs < through) {
            result.push({ ts, value: result.length + 1 });
        }
        if (!rises && last !== value) { result.push({ ts, value }); }
        last = value;
    }
    return result;
}
function spans(index, topic, start, end, step) {
    const through = instant(end);
    const gap = Math.max(1, Number(step) || 1000) * 1000;
    const result = [];
    let last;
    for (const point of index.range(topic, instant(start), through)) {
        if (point.observedAtUs === through) { break; }
        const { ts, value } = sample(point);
        const current = result.at(-1);
        if (!current || current.value !== value || point.observedAtUs - last > gap) { result.push({ ts, value, until: ts }); }
        else { current.until = ts; }
        last = point.observedAtUs;
    }
    return result;
}
function series(index, topic, start, end, step) {
    const width = Math.max(1, Math.floor(step / 1000)) * 1000000;
    if (!Number.isSafeInteger(width)) { throw new Error('Invalid bucket'); }
    const result = [];
    for (const point of index.range(topic, instant(start), instant(end))) {
        const bucket = Math.floor(point.observedAtUs / width) * width / 1000;
        const { value } = sample(point);
        if (result.at(-1)?.ts.getTime() === bucket) { result.at(-1).value = value; }
        else { result.push({ ts: new Date(bucket), value }); }
    }
    return result;
}

// The port returns Date objects for chart points and fractional seconds for replay.
export default function metricSeries(index) {
    const methods = {
        latestForTopic(topic) {
            const point = index.before(topic, Infinity);
            return point ? sample(point) : null;
        },
        pollTopic(topic, after, until) {
            const items = [];
            for (const point of index.range(topic, instant(after), instant(until))) {
                if (point.observedAtUs > instant(after)) { items.push(sample(point)); }
                if (items.length === 100) { break; }
            }
            return items;
        },
        readings(topics, from) {
            const rows = [];
            for (const topic of new Set(topics)) {
                for (const point of index.range(topic, Math.round(from * 1000000) + 1, Number.MAX_SAFE_INTEGER)) {
                    rows.push({ topic, timestamp: point.observedAtUs / 1000000, value: sample(point).value });
                }
            }
            return rows.sort((a, b) => { return a.timestamp - b.timestamp || Buffer.compare(Buffer.from(a.topic), Buffer.from(b.topic)); });
        },
        changesForTopic(...args) { return levels(index, ...args, false); },
        risesForTopic(...args) { return levels(index, ...args, true); },
        holdsForTopic(...args) { return spans(index, ...args); },
        rangeForTopic(...args) { return series(index, ...args); }
    };
    return Object.fromEntries(Object.entries(methods).map(([name, fn]) => {
        return [name, (...args) => { return Promise.resolve().then(() => { return fn(...args); }); }];
    }));
}
