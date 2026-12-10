import { intervalSource } from '@yarkivaev/source-to-sink';
import operationAmqp from '../../infrastructure/sync/operationAmqp.js';

/** Persist only the canonical operation fields, then publish the supplied event. */
export function operationEventSink(operations, publish) {
    if (typeof operations?.upsert !== 'function') { throw new Error('Operations port must have an upsert() method'); }
    if (typeof publish !== 'function') { throw new Error('Publish must be a function'); }
    return {
        async accept(item) {
            const { machine, 'occurred_at': occurredAt, kind, key, payload } = item;
            await operations.upsert({ machine, 'occurred_at': occurredAt, kind, key, payload });
            await publish(item);
        }
    };
}

async function consume(deps, transformer, rows, checkpoint) {
    let mark;
    for (const row of rows) {
        deps.signal?.throwIfAborted();
        // eslint-disable-next-line no-await-in-loop -- The checkpoint advances only after the complete ordered page.
        await transformer.accept(row);
        mark = checkpoint(row);
    }
    return mark;
}

async function page(deps, transformer, settings, limits) {
    deps.signal?.throwIfAborted();
    const cursor = await deps.checkpoints.read(deps.source, deps.machine);
    deps.signal?.throwIfAborted();
    const rows = await deps.fetchRows(cursor);
    deps.signal?.throwIfAborted();
    if (rows.length > limits.records || Buffer.byteLength(JSON.stringify(rows)) > limits.bytes) {
        throw new Error(settings.capacityError);
    }
    if (!rows.length) { return; }
    const [timestamp, id] = await consume(deps, transformer, rows, settings.checkpoint);
    deps.signal?.throwIfAborted();
    await deps.checkpoints.write(deps.source, deps.machine, timestamp, id);
}

async function pass(deps, transformer, settings, bridge) {
    const limits = { bytes: deps.limits?.maxBytes ?? 1048576, records: deps.limits?.maxRecords ?? 1000 };
    const release = deps.budget?.reserve(limits);
    try { await page(deps, transformer, settings, limits); }
    finally { release?.(); }
    if (typeof deps.reconcile === 'function') { await deps.reconcile(bridge); }
}

/** Apply one bounded ordered source page at a time and checkpoint only committed work. */
export default function checkpointedOperationPoll(deps, settings) {
    const session = operationAmqp(deps.amqpUrl, { predeclared: deps.amqpPredeclared });
    const local = !deps.amqpUrl && typeof deps.publish === 'function';
    const bridge = { publish: local ? deps.publish : session.publish };
    const transformer = settings.transform(operationEventSink(deps.operations, (item) => {
        deps.signal?.throwIfAborted();
        return bridge.publish(item);
    }));
    function runOnce() { return pass(deps, transformer, settings, bridge); }
    function connect() { return session.start().catch((error) => { settings.report('amqp', error); }); }
    async function tick() {
        try {
            if (deps.amqpUrl && !session.active()) { await connect(); }
            await runOnce();
        } catch (error) {
            settings.report('poll', error);
            if (deps.amqpUrl && /channel|connection|socket/iu.test(error.message)) { await session.stop(); }
        }
    }
    const source = intervalSource(deps.pollSeconds * 1000, { accept: tick });
    return {
        runOnce,
        async start() { await connect(); await source.start(); },
        async stop() { await source.stop(); await session.stop(); }
    };
}
