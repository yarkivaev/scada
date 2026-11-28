import { intervalSource } from '@yarkivaev/source-to-sink';
import amqpSink from '../../infrastructure/streams/amqpSink.js';
import compositeLifecycle from './compositeLifecycle.js';
import taskState from './taskState.js';

function validatePending(state, limits, label) {
    const { pending } = state.snapshot();
    if (pending && (Buffer.byteLength(JSON.stringify(pending)) > limits.bytes || pending.event.records.length > limits.records)) {
        throw new Error(`${label} recovered page capacity exceeded`);
    }
}
function telemetry(output, context, binding) {
    const writes = new Map();
    return {
        write(events) {
            const lifecycle = { interrupted: false };
            const operation = events.flatMap((event) => { return event.records; }).reduce(async (previous, record) => {
                await previous;
                context.signal.throwIfAborted();
                if (lifecycle.interrupted) { throw new Error(`${binding.label} publication interrupted`); }
                await binding.publish(output, record);
            }, Promise.resolve());
            writes.set(operation, lifecycle);
            return operation.finally(() => { writes.delete(operation); });
        },
        interrupt() { writes.forEach((lifecycle) => { lifecycle.interrupted = true; }); },
        releaseWhenSettled(release) {
            if (!writes.size) { release(); return; }
            void Promise.allSettled([...writes.keys()]).then(release);
        }
    };
}
function validatePage(value, count, limits, label) {
    if (count > limits.records || Buffer.byteLength(JSON.stringify(value)) > limits.bytes) { throw new Error(`${label} page capacity exceeded`); }
}
async function emit({ state, sinks, context, binding }, records, held) {
    for (const record of records) {
        const eventId = `${context.taskId}:${binding.eventPrefix}:${record.eventId}`;
        // eslint-disable-next-line no-await-in-loop
        await state.deliver({ eventId, records: [record] }, sinks, held);
    }
}
async function page(bag) {
    const { reader, state, sinks, context, limits, binding } = bag;
    const { label } = binding;
    validatePending(state, limits, label);
    await state.resume(sinks);
    context.signal.throwIfAborted();
    const cursor = await binding.cursor(reader, state, context.signal);
    const rows = await binding.read(reader, cursor, context.signal);
    context.signal.throwIfAborted();
    validatePage(rows, rows.length, limits, label);
    const { records, next } = binding.fold(rows, cursor);
    validatePage(records, records.length, limits, label);
    if (records.length) { await emit(bag, records, cursor); }
    await state.checkpoint(next);
}
async function poll(bag) {
    bag.context.signal.throwIfAborted();
    const release = bag.context.budget.reserve(bag.limits);
    try { await page(bag); bag.context.report?.({ read: true }); }
    catch (error) { bag.sinks.telemetry.interrupt(); throw error; }
    finally { bag.sinks.telemetry.releaseWhenSettled(release); }
}
function create(spec, context, services, binding) {
    if (!context.stateStore) { throw new TypeError(`${binding.label} requires an in-process stateStore`); }
    const state = taskState(context.stateStore, { ...spec, taskId: context.taskId, signal: context.signal });
    const limits = { bytes: Math.min(spec.source.maxResponseBytes ?? 1048576, spec.limits?.maxBytes ?? 1048576), records: spec.limits?.maxRecords ?? binding.defaultMaxRecords };
    const reader = services.reader({ ...spec.source, maxResponseBytes: limits.bytes, maxBytes: limits.bytes, signal: context.signal });
    const output = services.sink(spec.sink.url, spec.sink.options ?? binding.sinkDefaults);
    const sinks = { telemetry: telemetry(output, context, binding) };
    const source = services.periodic(spec.pollMs ?? 5000, { accept() { return poll({ reader, state, sinks, context, limits, binding }); } }, { immediate: true, acceptTimeoutMs: 2 * ((spec.writeTimeoutMs ?? 10000) + (spec.source.timeoutMs ?? 10000)) + 1000, onError: context.report });
    return compositeLifecycle({ outputs: [{ start() { return state.open(); }, stop() { return Promise.resolve(); } }, output], inputs: [source] });
}
/** Run bounded cursor pages with resumable per-record confirmation and cancellation. */
export default function pagedDelivery(binding, { reader, sink = amqpSink, periodic = intervalSource } = {}) {
    return {
        validate(spec) {
            if (spec.delivery !== 'durable' || !spec.stateVersion || !spec.compatibilityKey) {
                throw new TypeError(`${binding.label} delivery state configuration required`);
            }
            binding.validate(spec);
        },
        resources() { return []; },
        create(spec, context) { return create(spec, context, { reader, sink, periodic }, binding); }
    };
}
