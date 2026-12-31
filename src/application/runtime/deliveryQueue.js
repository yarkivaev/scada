import memoryDeliveryStore from '../../infrastructure/persistence/runtime/memoryDeliveryStore.js';
import deliverySessions from './deliverySessions.js';
import deliveryOperations from './deliveryOperations.js';
import deliveryPublications from './deliveryPublications.js';

function snapshot(operation, checkBytes) {
    const json = JSON.stringify(operation); checkBytes(Buffer.byteLength(json));
    const frozen = JSON.parse(json);
    if (frozen.kind === 'append') { frozen.recipients = frozen.event.destinations.map((item) => { return item.id; }); }
    return { operation: frozen, bytes: Buffer.byteLength(JSON.stringify(frozen)) };
}
/* eslint max-lines-per-function: ["error", 125], max-statements: ["error", 25] */
/** Node-owned delivery using an injectable store and bounded publication sessions. */
export default function deliveryQueue(options, spool = memoryDeliveryStore(options)) {
    const commands = deliveryOperations((operations) => { return spool.mutateMany(operations); }, options);
    const sessions = deliverySessions(options.factory, options.writeTimeoutMs);
    const batchSize = options.batchSize ?? 100;
    if (!Number.isSafeInteger(batchSize) || batchSize <= 0) { throw new TypeError('Positive safe batchSize required'); }
    const publications = deliveryPublications(commands, sessions, options);
    const receiptWindow = Math.min(publications.limit, options.maxOperations ?? 128);
    const clock = options.clock ?? (() => { return performance.now(); });
    const cooldown = options.failureCooldownMs ?? 10000;
    if (!Number.isSafeInteger(cooldown) || cooldown < 0) { throw new TypeError('Nonnegative safe failureCooldownMs required'); }
    const blocked = new Map();
    const state = { draining: false, closed: false, full: false };
    async function drain() {
        state.draining = true;
        const result = { delivered: 0, failed: 0 };
        const receipts = new Set();
        function failure(error) {
            result.failed += 1;
            try { options.onError?.(error); } catch {
                // Observers cannot prevent independent recipient progress or release.
            }
        }
        async function flush() { commands.flush(); await Promise.all(receipts); }
        function receive(row, id) {
            const target = row.targets[id];
            const receipt = Promise.resolve().then(() => { return publications.publish(row, id); })
                .then(() => { result.delivered += 1; blocked.delete(target); }, error => {
                    blocked.delete(target); blocked.set(target, clock() + cooldown);
                    if (blocked.size > 128) { blocked.delete(blocked.keys().next().value); }
                    failure(error);
                }).finally(() => { receipts.delete(receipt); });
            receipts.add(receipt);
        }
        async function advance(row, id) {
            if (!state.closed && publications.available(row, id) && (blocked.get(row.targets[id]) ?? -Infinity) <= clock()
                && (spool.hasAdmission?.(row.event.eventId, row.admission, id) ?? true)) { receive(row, id); }
            if (receipts.size >= receiptWindow) { await Promise.race(receipts); }
        }
        try {
            for (const [target, until] of blocked) { if (until <= clock()) { blocked.delete(target); } }
            const rows = await commands.barrier(() => { return spool.pendingFair(batchSize, blocked.keys()); });
            Object.assign(state, { full: rows.length === batchSize });
            for (const row of rows) {
                for (const id of row.remaining) {
                    // Actual timed-out publications retain their global slots across page/caller completion.
                    // eslint-disable-next-line no-await-in-loop
                    await advance(row, id);
                }
            }
            return result;
        } finally { try { await flush(); } finally { Object.assign(state, { draining: false }); } }
    }
    return {
        open() {
            if (state.closed) { return Promise.reject(new Error('Delivery queue closed')); }
            return commands.barrier(() => { return spool.open(); });
        },
        accept(event, destinations) {
            if (state.closed) { return Promise.reject(new Error('Delivery queue closed')); }
            if (!destinations?.length || destinations.some((item) => { return item.type !== 'amqp'; })) {
                return Promise.reject(new TypeError('Queued delivery requires confirmed AMQP destinations'));
            }
            return commands.mutate((checkBytes) => { return snapshot({ kind: 'append', event: { eventId: event.eventId, observation: event, destinations } }, checkBytes); });
        },
        drain() {
            if (state.draining || state.closed) { return Promise.resolve({ delivered: 0, failed: 0 }); }
            const result = drain(); state.activeDrain = result; return result;
        },
        close() {
            state.closed = true; commands.flush();
            state.closing ??= (async () => {
                await state.activeDrain?.catch(() => {
                    // Drain caller receives the original error.
                });
                await sessions.close();
                await commands.idle();
                await spool.close();
            })().catch((error) => { state.closing = null; throw error; });
            return state.closing;
        },
        peek(limit = 1000) {
            if (state.closed) { return Promise.reject(new Error('Delivery queue closed')); }
            return commands.barrier(() => { return spool.peek(limit); });
        },
        progress() {
            const pairs = !state.closed && spool.accounting?.();
            if (!pairs) { return null; }
            const usage = commands.status();
            return { ...pairs, inFlight: publications.inFlight(), draining: state.draining,
                queuedOperations: usage.operations, queuedBytes: usage.bytes };
        },
        status() {
            const usage = commands.status();
            return { ...spool.status(), queuedOperations: usage.operations, queuedBytes: usage.bytes, drainFull: state.full };
        }
    };
}
