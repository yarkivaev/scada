import deadline from '../../infrastructure/streams/deadline.js';
import { centralHistoricalWork, edgeHistoricalWork } from './historicalWork.js';

const terminal = new Set(['delivered', 'committed', 'insufficient-data', 'unchanged']);

function requestsByTarget(items, blocked) {
    const targets = new Map();
    for (const { request } of items) {
        const { targetId } = request;
        if (!blocked.has(targetId)) {
            const pending = targets.get(targetId) ?? [];
            pending.push(request);
            targets.set(targetId, pending);
        }
    }
    return targets;
}

function bounded(advance, request, timeoutMs) {
    const controller = new AbortController();
    const result = advance(request, { signal: controller.signal });
    return deadline(result, timeoutMs, 'Historical segment work', error => { controller.abort(error); });
}

async function advanceTarget(requests, { advance, onError, timeoutMs }) {
    for (const request of requests) {
        try {
            // Each job waits for confirmed completion of the previous job for the target.
            // eslint-disable-next-line no-await-in-loop
            const { status } = await bounded(advance, request, timeoutMs);
            if (!terminal.has(status)) { return false; }
        } catch (error) {
            onError(error, request);
            return false;
        }
    }
    return true;
}

function orderedScan(jobs, options, size) {
    const blocked = new Set();
    let cursor;
    function advanceCursor(next) {
        cursor = next;
        if (next === null) { blocked.clear(); }
    }
    return async function scan() {
        const { items, after } = await jobs.pending('central', { after: cursor, limit: size });
        const targets = requestsByTarget(items, blocked);
        await Promise.all(Array.from(targets, async ([targetId, requests]) => {
            if (!await advanceTarget(requests, options)) { blocked.add(targetId); }
        }));
        advanceCursor(after);
        return { examined: items.length, more: after !== null };
    };
}

function positiveInteger(value) { return Number.isSafeInteger(value) && value > 0; }
function ignoreError() { return undefined; }

function historicalWorker({ jobs, advance, pageSize = 32, intervalMs = 1000, timeoutMs = 10000, onError = ignoreError }) {
    if (![pageSize, intervalMs, timeoutMs].every(positiveInteger) || pageSize > 128) {
        throw new TypeError('Invalid historical worker limits');
    }
    const scan = orderedScan(jobs, { advance, onError, timeoutMs }, pageSize);
    let running = false;
    let timer;
    let inFlight;

    function drain() {
        inFlight ??= scan().finally(() => { inFlight = undefined; });
        return inFlight;
    }

    function schedule(delay) {
        if (!running) { return; }
        timer = setTimeout(() => {
            void drain().then(({ more }) => { schedule(more ? 0 : intervalMs); }, error => {
                onError(error);
                schedule(intervalMs);
            });
        }, delay).unref();
    }

    return {
        drain,
        start() {
            if (!running) {
                running = true;
                schedule(0);
            }
        },
        async stop() {
            running = false;
            clearTimeout(timer);
            await inFlight;
        }
    };
}

/** Opt-in worker; send must resolve only after authenticated, durable central admission. */
export function edgeHistoricalWorker({ jobs, send, ...options }) {
    const { route, deliver } = edgeHistoricalWork({ jobs, send });
    return { route, ...historicalWorker({ ...options, jobs, advance: deliver }) };
}

/** Opt-in worker; submitProposal routes to the active edge writer and returns its commit receipt. */
export function centralHistoricalWorker({ jobs, readContext, calculate, submitProposal, ...options }) {
    const { admit, run } = centralHistoricalWork({ jobs, readContext, calculate, submitProposal });
    return { admit, ...historicalWorker({ ...options, jobs, advance: run }) };
}
