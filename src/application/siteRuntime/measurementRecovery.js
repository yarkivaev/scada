import { setTimeout as sleep } from 'node:timers/promises';
import { verifiedEntry } from '../../infrastructure/messaging/rabbitmq/orderedStream.js';

const limit = 16;
const windowSize = 64;
const fallback = Symbol('large recovery window');

function check(ok) {
    if (!ok) { throw Object.assign(new Error('Invalid measurement recovery prefix'), { code: 'RECOVERY_PREFIX' }); }
}

// Verify the saved anchor before skipping it. Log offsets can have gaps.
// Each signed owner change must remain ordered relative to its own intervals.
export function measurementPage(messages, stream, trusted, first, previous) {
    check(messages.length > 0 && messages.length <= limit);
    let last = previous;
    return messages.map((message, i) => {
        const offset = message.properties.headers['x-stream-offset'];
        check(Number.isSafeInteger(offset) && offset >= 0);
        if (first && i === 0) { check(offset === (previous ?? 0)); }
        else { check(offset > last); }
        last = offset;
        const { entry, role } = verifiedEntry(stream, trusted, JSON.parse(message.content.toString()));
        return { offset, entry, role };
    });
}

// A stream can interleave many independent writers. Verify bounded groups
// before committing one transaction per source per recovery window.
export function verifiedWindow(messages, stream, trusted, first, previous) {
    check(messages.length > 0 && messages.length <= windowSize);
    const result = [];
    for (let i = 0; i < messages.length; i += limit) {
        const part = measurementPage(messages.slice(i, i + limit), stream, trusted, first && !i,
            result.at(-1)?.offset ?? previous);
        result.push(...part);
    }
    return result;
}

function inbox(channel, capacity) {
    let failure;
    let wake;
    let bytes = 0;
    let truncated = false;
    const pending = [];
    function stop() {
        failure ??= Object.assign(new Error('Measurement recovery interrupted'), { code: 'RECOVERY_CHANNEL' });
        wake?.();
    }
    channel.on('error', stop).on('close', stop);
    function fits(nextBytes) {
        if (capacity > limit && nextBytes > 8 * 1024 * 1024) {
            failure = fallback;
            pending.length = 0;
            wake?.();
            return false;
        }
        if (pending.length >= 256 || nextBytes > 16 * 1024 * 1024) {
            if (pending.length < 2) { stop(); return false; }
            truncated = true;
            wake?.();
            return false;
        }
        return true;
    }
    function receive(message) {
        if (!message) { stop(); return; }
        if (failure || truncated) { return; }
        // Stream deliveries can cross the credit boundary in the same
        // dispatch. Keep the excess for the next page, with a hard bound.
        bytes += message.content.length;
        if (!fits(bytes)) { return; }
        pending.push(message);
        if (pending.length === capacity) { wake?.(); }
    }
    async function read() {
        if (pending.length < capacity && !failure && !truncated) {
            await new Promise(resolve => {
                const timer = setTimeout(resolve, 750);
                wake = () => { clearTimeout(timer); resolve(); };
            });
            wake = undefined;
        }
        if (failure) { throw failure; }
        const page = pending.splice(0, capacity);
        for (const message of page) { bytes -= message.content.length; }
        return page;
    }
    return { receive, read, truncated() { return truncated; } };
}

function pages(queue) {
    return {
        [Symbol.asyncIterator]() { return this; },
        async next() { return { done: false, value: await queue.read() }; }
    };
}

async function project(queue, { channel, stream, replica, trusted, start, capacity, memory }) {
    let first = true;
    for await (const page of pages(queue)) {
        if (!page.length) {
            check(!first || start === null);
            return false;
        }
        const entries = verifiedWindow(page, stream, trusted, first, replica.cursor());
        await replica.restore(entries, () => { return sleep(memory ? 0 : 1000); });
        channel.ack(page.at(-1), true);
        // Nothing beyond this page was acknowledged. A new channel
        // revalidates the exact anchor before consuming the remaining tail.
        if (queue.truncated()) {
            check(replica.cursor() !== start);
            return true;
        }
        if (page.length < capacity) { return false; }
        first = false;
    }
    return false;
}

async function drain(channel, { stream, replica, trusted, memory }, capacity) {
    const queue = inbox(channel, capacity);
    const start = replica.cursor();
    await channel.prefetch(capacity);
    await channel.consume(stream, queue.receive, { arguments: { 'x-stream-offset': start ?? 'first' } });
    return project(queue, { channel, stream, replica, trusted, start, capacity, memory });
}

async function recover(connection, options, capacity) {
    async function attempt() {
        const channel = await connection.createChannel();
        try { return await drain(channel, options, capacity); }
        finally { await channel.close(); }
    }
    let repeat = true;
    while (repeat) {
        // Each new consumer must follow the preceding channel close.
        // eslint-disable-next-line no-await-in-loop
        repeat = await attempt();
    }
}

// A large window is never acknowledged or applied. Reopen from the
// exact durable cursor on a new channel with the original small credit.
export default async function measurementRecovery(connection, options) {
    try { await recover(connection, options, windowSize); }
    catch (error) {
        if (error !== fallback) { throw error; }
        await recover(connection, options, limit);
    }
}

// An interrupted page is replayed from the oldest per-source checkpoint.
// No transaction is held during the pause or across a broker round trip.
function recoveryGroups(stream, targets, previous, entries) {
    const groups = new Map();
    let last = previous;
    for (const item of entries) {
        const { offset, entry } = item;
        check(entry.stream === stream && targets.has(entry.targetId));
        check(Number.isSafeInteger(offset) && (last === null ? offset === 0 : offset > last));
        last = offset;
        const target = targets.get(entry.targetId);
        const cursor = target.cursor();
        if (cursor === null || offset > cursor) {
            if (!groups.has(target)) { groups.set(target, []); }
            groups.get(target).push(item);
        }
    }
    return { groups, last };
}

export function restorePage(stream, targets, previous, entries, pause) {
    const { groups, last } = recoveryGroups(stream, targets, previous, entries);
    const notifications = new Map();
    async function run() {
        for await (const [target, items] of groups) {
            await pause();
            target.writePage(items, notifications);
        }
        for (const item of entries) { notifications.get(item)?.(); }
        return last;
    }
    return run();
}
