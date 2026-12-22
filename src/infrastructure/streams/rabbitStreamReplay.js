import { on } from 'node:events';
import amqp from 'amqplib';
import { parseStreamOffset } from '../../application/streamProcessing/streamCursor.js';

function amqpOffset(value) {
    const offset = parseStreamOffset(value);
    if (offset > BigInt(Number.MAX_SAFE_INTEGER)) {
        throw new RangeError('The AMQP Stream adapter cannot represent this offset exactly');
    }
    return Number(offset);
}

function delivery(message) {
    const offset = message.properties?.headers?.['x-stream-offset'];
    const eventId = message.properties?.messageId;
    if (!Number.isSafeInteger(offset) || offset < 0 || typeof eventId !== 'string' || !eventId) {
        throw new Error('Expected an unfiltered RabbitMQ Stream delivery with a broker offset and stable message ID');
    }
    return { offset, eventId, body: message.content };
}

function checkAnchor(record, after) {
    if (after ? record.offset !== amqpOffset(after.offset) || record.eventId !== after.eventId : record.offset !== 0) {
        throw Object.assign(new Error('The saved stream anchor is no longer available'), { code: 'STREAM_ANCHOR_LOST' });
    }
}

async function applyWindow(channel, messages, { after, apply }, incarnation) {
    let previous;
    for await (const [message] of messages) {
        const record = delivery(message);
        if (previous === undefined) { checkAnchor(record, after); }
        else if (record.offset <= previous) { throw new Error('RabbitMQ Stream offsets lost their delivery order'); }
        const replayedAnchor = previous === undefined && Boolean(after);
        previous = record.offset;
        const current = { ...record, offset: String(record.offset), incarnation };
        const done = !replayedAnchor && await apply(current);
        channel.ack(message);
        if (done) { return current; }
    }
    throw new Error('RabbitMQ Stream closed before the replay window finished');
}

async function consumeWindow(channel, { after, signal, apply }, stream, incarnation) {
    const position = after ? { '!': 'long', value: amqpOffset(after.offset) } : 'first';
    const messages = on(channel, 'replay-delivery', { signal, close: ['close'] });
    try {
        await channel.prefetch(1);
        await channel.consume(stream, (message) => {
            if (message) { channel.emit('replay-delivery', message); }
            else { channel.emit('error', new Error('The broker cancelled Stream replay')); }
        }, { noAck: false, arguments: { 'x-stream-offset': position } });
        return await applyWindow(channel, messages, { after, apply }, incarnation);
    } finally { await messages.return(); }
}

function replayOptions(url, tls) {
    if (tls === undefined) { return { timeout: 5000 }; }
    const endpoint = new URL(url);
    const { ca, cert, key } = tls ?? {};
    if (endpoint.protocol !== 'amqps:' || !endpoint.hostname ||
        ![ca, cert, key].every(value => { return Buffer.isBuffer(value) && value.length > 0; }) ||
        Object.keys(tls).some(name => { return !['ca', 'cert', 'key'].includes(name); })) {
        throw new TypeError('Invalid replay TLS credentials or endpoint');
    }
    return { timeout: 5000, ca, cert, key, servername: endpoint.hostname, rejectUnauthorized: true };
}

/**
 * Read a bounded window directly from a predeclared RabbitMQ Stream.
 * Resume from the last durable delivery and verify it before applying new data.
 * The callback finishes the window by returning true and must be durable before it resolves.
 */
export default async function rabbitStreamReplay({ url, stream, incarnation, tls }, options) {
    if (options.after && options.after.incarnation !== incarnation) {
        throw Object.assign(new Error('The saved position belongs to a different stream incarnation'), { code: 'STREAM_IDENTITY_CHANGED' });
    }
    const connection = await amqp.connect(url, replayOptions(url, tls));
    connection.on('error', () => {
        // The channel close ends the replay window.
    });
    try {
        return await consumeWindow(await connection.createChannel(), options, stream, incarnation);
    } finally {
        if (connection.connection?.stream?.destroyed !== true) { await connection.close(); }
    }
}
