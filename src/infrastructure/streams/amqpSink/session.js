import amqp from 'amqplib';
import brokerClose, { destroyConnection } from '../brokerClose.js';
import deadline from '../deadline.js';

export function report(state, error) {
    try { state.options.onError?.(error); } catch {
        // Diagnostics cannot break recovery.
    }
}
function disconnected(error) {
    return Object.assign(new Error('AMQP connection closed before confirmation', { cause: error }), { code: 'AMQP_DISCONNECTED' });
}

export function closeLive(live) {
    if (!live) { return Promise.resolve(); }
    live.closing ??= Promise.resolve().then(async () => {
        live.pending.forEach((settle) => { settle(disconnected()); });
        // A closed transport fences the channel even when amqplib did not emit an AMQP close.
        if (live.connection?.connection?.stream?.destroyed) { return; }
        await brokerClose([
            () => { return live.channel?.close(); }, () => { return live.connection?.close(); }
        ], live.options.stopTimeoutMs, 'AMQP close', () => { destroyConnection(live.connection); });
    });
    return live.closing;
}
function retry(state, epoch) {
    if (state.wanted && state.epoch === epoch && !state.retry) {
        state.retry = setTimeout(() => {
            state.retry = null;
            void state.reopen().catch((error) => { report(state, error); });
        }, state.options.retryMs);
    }
}
async function dispose(state, live) {
    try { await closeLive(live); }
    catch (failure) {
        const transport = live.connection?.connection?.stream;
        if (typeof transport?.destroy === 'function') { destroyConnection(live.connection); }
        else if (live.connection) { state.fatal = failure; }
        report(state, failure);
    }
}

function drop(state, live, error) {
    if (live.dead) { return; }
    live.dead = true;
    live.pending.forEach((settle) => { settle(disconnected(error)); });
    if (state.live === live) { state.live = null; }
    if (error) { report(state, error); }
    void dispose(state, live).then(() => { retry(state, live.epoch); });
}
function bind(state, live, handle) {
    handle.on('error', (error) => { drop(state, live, error); });
    handle.on('close', () => { drop(state, live); });
}
function bindConnection(state, live) {
    bind(state, live, live.connection);
    const transport = live.connection.connection;
    transport?.stream?.once?.('close', () => {
        const error = disconnected();
        // Let amqplib release channels and heartbeat timers if the transport closed without an end or error.
        transport.onSocketError?.(error);
        drop(state, live, error);
    });
}

function returned(live, message) {
    const settle = live.returns.get(message.properties?.headers?.['x-source-to-sink-publish-id']);
    const error = new Error(`AMQP publication returned unroutable: ${message.fields?.replyText || 'NO_ROUTE'}`);
    error.code = 'AMQP_UNROUTABLE';
    if (settle) { settle(error); } else { live.fail(error); }
}
async function configure(state, live) {
    // This attempt owns live; stop closes it after opening settles and epoch is checked below.
    // eslint-disable-next-line require-atomic-updates
    live.channel = await live.connection.createConfirmChannel();
    bind(state, live, live.channel);
    live.channel.on('return', (message) => { returned(live, message); });
    live.channel.on('drain', () => { live.blocked = false; });
    await Promise.all((state.options.exchanges || []).map((item) => {
        return live.channel.assertExchange(item.name, item.type || 'topic', item.options || {durable: true});
    }));
    await Promise.all((state.options.queues || []).map((item) => {
        return live.channel.assertQueue(item.name, item.options || { durable: true, autoDelete: false });
    }));
    await Promise.all((state.options.bindings || []).map((item) => {
        return live.channel.bindQueue(item.queue, item.exchange, item.pattern, item.args);
    }));
}
function current(state, live) {
    return live.epoch === state.epoch && state.wanted;
}

async function connect(state, live, attempt) {
    try {
        live.connection = await (state.options.connect || amqp.connect)(state.url, {
            timeout: state.options.connectTimeoutMs, signal: attempt.signal
        });
        bindConnection(state, live);
        if (!current(state, live)) { await dispose(state, live); return; }
        await configure(state, live);
        if (live.dead) { throw new Error('AMQP session closed during initialization'); }
        if (!current(state, live)) { await dispose(state, live); return; }
        state.live = live;
    } catch (error) {
        await dispose(state, live);
        throw error;
    }
}

export function begin(state) {
    if (state.fatal) { return Promise.reject(state.fatal); }
    if (state.live) { return Promise.resolve(); }
    if (state.opening) { return state.opening; }
    if (!state.wanted) { return Promise.resolve(); }
    clearTimeout(state.retry);
    state.retry = null;
    const attempt = new AbortController();
    const live = { options: state.options, connection: null, channel: null, pending: new Set(), returns: new Map(),
        epoch: state.epoch, dead: false, blocked: false, fail(error) { drop(state, live, error); } };
    let timedOut = false;
    state.opening = deadline(connect(state, live, attempt), state.options.connectTimeoutMs, 'AMQP connect', () => {
        timedOut = true;
        if (current(state, live)) {
            state.epoch += 1;
            attempt.abort();
            destroyConnection(live.connection);
        }
    }).catch((error) => {
        retry(state, timedOut ? live.epoch + 1 : live.epoch);
        throw error;
    }).finally(() => { state.opening = null; });
    return state.opening;
}
