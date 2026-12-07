import { queueIdentity } from '../../infrastructure/deploy/highAvailability/queueContracts.js';

function depth(row) { return row.ready + row.unacked; }
function scope({ node, vhost }) { return JSON.stringify([node, vhost]); }
function active(row) { return row.inbound > 0 || depth(row) > 0; }

function windows(current, history, windowMs) {
    const samples = [current];
    for (const snapshot of history.toSorted((a, b) => { return b.at - a.at; })) {
        if (samples.at(-1).at - snapshot.at >= windowMs && snapshot.complete) { samples.push(snapshot); }
        if (samples.length === 4) { break; }
    }
    if (samples.length !== 4 || samples[0].at - samples[3].at > 4 * windowMs) { return null; }
    return samples.map(({ row }) => { return row; });
}

function intervalsFor(rows) {
    const valid = rows.every((row) => {
        return row && row.generation && row.generation === rows[0].generation
            && Number.isFinite(row.published) && Number.isFinite(row.acknowledged) && Number.isFinite(depth(row));
    });
    if (!valid) { return null; }
    return rows.slice(1).map((prior, i) => {
        const newer = rows[i];
        return { reset: newer.uptimeMs < prior.uptimeMs, published: newer.published - prior.published, acknowledged: newer.acknowledged - prior.acknowledged,
            depthChange: depth(newer) - depth(prior) };
    });
}

function trend(current, history, minimum, windowMs) {
    const rows = windows(current, history, windowMs);
    const intervals = rows && intervalsFor(rows);
    if (!intervals || intervals.some(({ reset, published, acknowledged }) => { return reset || published < 0 || acknowledged < 0; })) { return null; }
    if (intervals.every(({ published, acknowledged, depthChange }) => { return published > acknowledged && depthChange > 0; })
        && depth(rows[0]) - depth(rows[3]) >= minimum) { return 'backlog-growing'; }
    if (depth(rows[0]) >= minimum && intervals.every(({ acknowledged, depthChange }) => { return acknowledged === 0 && depthChange >= 0; })) {
        return 'no-delivery-progress';
    }
    return null;
}

function reserve(contract, row) {
    if (contract.maxBytes !== undefined && (row.maxBytes !== contract.maxBytes || row.overflow !== 'reject-publish')) {
        return { state: 'unknown', reason: 'reserve-policy-unverified' };
    }
    const limits = [[contract.maxBytes, row.bytes], [contract.maxAgeMs, row.oldestAgeMs]];
    if (limits.some(([limit, value]) => { return limit !== undefined && value >= limit; })) {
        return { state: 'degraded', reason: 'reserve-limit' };
    }
    const known = limits.every(([limit, value]) => { return limit === undefined || Number.isFinite(value); });
    return { state: known ? 'reserve' : 'unknown', ...(!known && { reason: 'reserve-limit-unverified' }) };
}

function consumer(contract, row, history, snapshot, config) {
    if (row.consumers === 0) {
        const earlier = history.slice(0, 2);
        const confirmed = earlier.length === 2 && earlier[0].at !== earlier[1].at && earlier.every((sample) => {
            return sample.complete && sample.at < snapshot.at && snapshot.at - sample.at <= config.maxAgeMs
                && sample.row?.consumers === 0 && active(sample.row);
        });
        return { state: 'degraded', reason: 'no-consumer', confirmed };
    }
    if (!row.owners?.includes(contract.owner)) { return { state: 'unknown', reason: 'consumer-unverified' }; }
    return null;
}

function progress(contract, row, snapshot, history, config) {
    switch (contract.type) {
    case 'reserve': return reserve(contract, row);
    case 'unclassified': return { state: 'unknown', reason: row.consumers === 0 ? 'unclassified-no-consumer' : 'owner-unclassified' };
    case 'shovel': return snapshot.shovels?.[contract.shovel] === 'running'
        ? null : { state: 'degraded', reason: 'shovel-stopped' };
    case 'consumer': return consumer(contract, row, history, snapshot, config);
    default: return { state: 'unknown', reason: 'owner-unclassified' };
    }
}

function knownCounters({ ready, unacked, consumers, inbound }) {
    return [ready, unacked, consumers, inbound].every((value) => { return Number.isFinite(value) && value >= 0; });
}

function local(contract, snapshot, history, config) {
    const recent = snapshot && snapshot.complete && snapshot.at <= config.now && config.now - snapshot.at <= config.maxAgeMs;
    if (!recent) { return { state: 'unknown', reason: 'observation-unavailable' }; }
    const row = snapshot.queues.find(({ name }) => { return name === contract.queue; });
    if (!row) { return { state: 'degraded', reason: 'missing-queue' }; }
    const result = { observed: row, at: snapshot.at };
    if (!knownCounters(row)) {
        return { ...result, state: 'unknown', reason: 'counter-unavailable' };
    }
    if (!active(row) && row.consumers === 0 && contract.type !== 'shovel') { return { ...result, state: 'idle' }; }
    const state = progress(contract, row, snapshot, history, config);
    const growth = state && state.state !== 'unknown' ? null : trend({ at: snapshot.at, row }, history, config.minGrowth, config.windowMs);
    return { ...result, ...(growth ? { state: 'degraded', reason: growth } : state ?? { state: 'healthy' }) };
}

function historyFor(previous) {
    const history = new Map();
    for (const snapshot of previous.toSorted((a, b) => { return b.at - a.at; })) {
        const key = scope(snapshot);
        history.set(key, [...(history.get(key) ?? []), snapshot]);
    }
    return history;
}

function contractsFor(contracts, observation) {
    const managed = new Map(contracts.map((contract) => { return [queueIdentity(contract), contract]; }));
    for (const snapshot of observation) {
        for (const { name } of snapshot.queues) {
            const row = { node: snapshot.node, vhost: snapshot.vhost, queue: name, type: 'unclassified' };
            const key = queueIdentity(row);
            if (!managed.has(key)) { managed.set(key, row); }
        }
    }
    return managed;
}

function endToEnd(result, evaluated) {
    if (result.state !== 'healthy' || result.contract.type !== 'shovel') { return result; }
    let next = result;
    const visited = new Set();
    while (next?.contract.type === 'shovel' && next.state === 'healthy' && !visited.has(next)) {
        visited.add(next);
        next = evaluated.get(queueIdentity(next.contract.target));
    }
    return next?.contract.type === 'consumer' && next.state === 'healthy'
        ? result : { ...result, state: 'degraded', reason: 'downstream-unverified' };
}

/** Evaluate each queue from bounded observations. Unknown state is never sufficient evidence for a write. */
export default function assessQueueHealth({ contracts, observation, previous = [], now,
    maxAgeMs = 90000, minGrowth = 100, windowMs = 300000 }) {
    const snapshots = new Map(observation.map((row) => { return [scope(row), row]; }));
    const history = historyFor(previous);
    const managed = contractsFor(contracts, observation);
    const evaluated = new Map();
    for (const [key, contract] of managed) {
        const group = scope(contract);
        const samples = (history.get(group) ?? []).map((sample) => {
            return { at: sample.at, complete: sample.complete, row: sample.queues.find(({ name }) => { return name === contract.queue; }) };
        });
        const result = local(contract, snapshots.get(group), samples, { now, maxAgeMs, minGrowth, windowMs });
        evaluated.set(key, { contract, ...result });
    }
    return Array.from(evaluated.values(), (result) => { return endToEnd(result, evaluated); });
}
