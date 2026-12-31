import { randomUUID } from 'node:crypto';

function publishOptions(record) {
    const options = record.options || {};
    if (!options.mandatory) { return options; }
    const headers = { ...options.headers, 'x-source-to-sink-publish-id': randomUUID() };
    return { ...options, headers };
}
function confirmFailure(error) {
    return Object.assign(new Error(error?.message ?? 'AMQP publish failed', { cause: error }), { code: 'AMQP_CONFIRM_FAILED' });
}
function send(live, record, body, options, settle) {
    try {
        if (!live.channel.publish(record.exchange, record.routingKey, body, options, (error) => {
            settle(error && confirmFailure(error));
        })) {
            live.blocked = true;
        }
    } catch (error) {
        // amqplib registers the confirm callback before encoding the frame.
        // A throw can leave a callback without a corresponding delivery tag.
        const failure = confirmFailure(error);
        settle(failure);
        live.fail(failure);
    }
}
/** Confirms one send, without replaying an outcome the broker may already have accepted. */
export default function publication(live, record, timeoutMs, signal) {
    // A batch shares one session, including records after a synchronous failure.
    if (live.dead) { return Promise.reject(Object.assign(new Error('AMQP session closed'), { code: 'AMQP_DISCONNECTED' })); }
    if (!record || typeof record.exchange !== 'string' || typeof record.routingKey !== 'string'
        || !(typeof record.body === 'string' || Buffer.isBuffer(record.body))) {
        return Promise.reject(new TypeError('AMQP record requires exchange, routingKey and string/Buffer body'));
    }
    if (signal?.aborted) { return Promise.reject(signal.reason || new Error('AMQP publish aborted')); }
    const options = publishOptions(record);
    return new Promise((resolve, reject) => {
        const body = Buffer.isBuffer(record.body) ? record.body : Buffer.from(record.body);
        let settled = false;
        const cancellation = { listener: null };
        const timer = { handle: null };
        function settle(error) {
            if (!settled) {
                settled = true;
                clearTimeout(timer.handle);
                signal?.removeEventListener('abort', cancellation.listener);
                live.pending.delete(settle);
                if (options.mandatory) { live.returns.delete(options.headers['x-source-to-sink-publish-id']); }
                if (error) { reject(error); } else { resolve(); }
            }
        }
        cancellation.listener = () => {
            const error = signal.reason || new Error('AMQP publish aborted');
            settle(error);
            live.fail(error);
        };
        timer.handle = setTimeout(() => {
            const error = Object.assign(new Error('AMQP publish confirmation timed out'), { code: 'AMQP_CONFIRM_TIMEOUT' });
            settle(error);
            live.fail(error);
        }, timeoutMs);
        live.pending.add(settle);
        if (options.mandatory) { live.returns.set(options.headers['x-source-to-sink-publish-id'], settle); }
        signal?.addEventListener('abort', cancellation.listener, { once: true });
        send(live, record, body, options, settle);
    });
}
