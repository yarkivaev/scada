import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import amqpSink from '../../../src/infrastructure/streams/amqpSink.js';

function broker() {
  const sent = [];
  const confirmations = [];
  const channel = Object.assign(new EventEmitter(), {
    assertExchange(...args) { sent.push(['exchange', ...args]); return Promise.resolve(); },
    publish(exchange, routingKey, body, options, confirmed) {
      sent.push(['publish', exchange, routingKey, body.toString(), options]);
      confirmations.push(confirmed);
      return true;
    },
    close() { channel.emit('close'); return Promise.resolve(); }
  });
  const connection = Object.assign(new EventEmitter(), {
    createConfirmChannel() { return Promise.resolve(channel); },
    close() { connection.emit('close'); return Promise.resolve(); }
  });
  return { connection, channel, sent, confirmations };
}
const record = {exchange: 'events', routingKey: 'line.temperature', body: '{"value":42}',
  options: {persistent: true, contentType: 'application/json'}};

describe('amqpSink', function() {
  it('declares explicit exchanges and waits for broker confirmation', async function() {
    const fixture = broker();
    const sink = amqpSink('amqp://localhost', {connect: () => { return Promise.resolve(fixture.connection); },
      exchanges: [{name: 'events', type: 'topic', options: {durable: true}}]});
    await sink.start();
    let done = false;
    const written = sink.write([record]).then(() => { done = true; });
    await new Promise((resolve) => { setImmediate(resolve); });
    assert.equal(done, false);
    assert.deepEqual(fixture.sent, [['exchange', 'events', 'topic', {durable: true}],
      ['publish', 'events', 'line.temperature', record.body, record.options]]);
    fixture.confirmations[0](null);
    await written;
    assert.equal(done, true);
    await sink.stop();
  });
  it('rejects failed confirms without replaying an uncertain publication', async function() {
    const fixture = broker();
    const sink = amqpSink('amqp://localhost', {connect: () => { return Promise.resolve(fixture.connection); }});
    await sink.start();
    const written = sink.write([record]);
    fixture.confirmations[0](new Error('nack'));
    await assert.rejects(written, /nack/u);
    assert.equal(fixture.sent.length, 1);
    await sink.stop();
  });
  it('retires the confirm channel when publish throws after registering a callback', async function() {
    const lost = broker();
    const recovered = broker();
    const publish = lost.channel.publish;
    const failure = new TypeError('frame encoding failed');
    let attempts = 0;
    let closed = false;
    lost.connection.once('close', () => { closed = true; });
    lost.channel.publish = (...args) => {
      if (args[1] === 'invalid') {
        lost.confirmations.push(args.at(-1));
        throw failure;
      }
      return publish(...args);
    };
    const sink = amqpSink('amqp://test', {
      retryMs: 10000,
      async connect() { attempts += 1; return attempts === 1 ? lost.connection : recovered.connection; }
    });
    try {
      await sink.start();
      const pending = ['first', 'second'].map((routingKey) => {
        return assert.rejects(sink.write([{ ...record, routingKey }]), { code: 'AMQP_DISCONNECTED' });
      });
      const batch = sink.write([{ ...record, routingKey: 'invalid' }, record]);
      await Promise.all([...pending, assert.rejects(batch, { code: 'AMQP_CONFIRM_FAILED', cause: failure })]);
      assert.equal(sink.active(), false);
      await assert.rejects(sink.write([record]), { code: 'AMQP_DISCONNECTED' });
      await new Promise((resolve) => { setImmediate(resolve); });
      assert.equal(closed, true);
      assert.deepEqual(lost.sent.map((row) => { return row[2]; }), ['first', 'second']);
      await sink.start();
      assert.equal(attempts, 2);
      assert.equal(recovered.sent.length, 0);
      let confirmed = false;
      const retry = sink.write([{ ...record, routingKey: 'first' }]).then(() => { confirmed = true; });
      for (const callback of lost.confirmations) { callback(null); }
      await new Promise((resolve) => { setImmediate(resolve); });
      assert.equal(confirmed, false);
      recovered.confirmations[0](null);
      await retry;
      assert.equal(confirmed, true);
    } finally { await sink.stop(); }
  });
  it('rejects offline writes and does not open duplicate sessions on repeated start', async function() {
    const fixture = broker();
    let connects = 0;
    const sink = amqpSink('amqp://localhost', {connect: () => { connects += 1; return Promise.resolve(fixture.connection); }});
    await assert.rejects(sink.write([record]), /not connected/u);
    await Promise.all([sink.start(), sink.start()]);
    assert.equal(connects, 1);
    assert.equal(sink.active(), true);
    await sink.stop();
    assert.equal(sink.active(), false);
  });
  it('closes a connection whose channel initialization failed', async function() {
    const fixture = broker();
    let closed = 0;
    fixture.connection.createConfirmChannel = () => { return Promise.reject(new Error('channel failed')); };
    fixture.connection.close = () => { closed += 1; return Promise.resolve(); };
    const sink = amqpSink('amqp://localhost', {connect: () => { return Promise.resolve(fixture.connection); }, retryMs: 10000});
    await assert.rejects(sink.start(), /channel failed/u);
    await sink.stop();
    assert.equal(closed, 1);
  });
  it('ignores a late connection after stop and supports a clean restart', async function() {
    let resolveConnection;
    const fixture = broker();
    const sink = amqpSink('amqp://localhost', {connect: () => { return new Promise((resolve) => { resolveConnection = resolve; }); }});
    const starting = sink.start();
    await new Promise((resolve) => { setImmediate(resolve); });
    const stopped = sink.stop();
    resolveConnection(fixture.connection);
    await Promise.all([starting, stopped]);
    assert.equal(sink.active(), false);
  });
  it('refuses more sends while transport is backpressured and resumes on drain', async function() {
    const fixture = broker();
    fixture.channel.publish = (...args) => { fixture.confirmations.push(args.at(-1)); return false; };
    const sink = amqpSink('amqp://localhost', {connect: () => { return Promise.resolve(fixture.connection); }});
    await sink.start();
    const first = sink.write([record]);
    await assert.rejects(sink.write([record]), /backpressure/u);
    fixture.confirmations[0](null);
    await first;
    fixture.channel.emit('drain');
    const second = sink.write([record]);
    fixture.confirmations[1](null);
    await second;
    await sink.stop();
  });
  it('retires a session after confirmation timeout without replaying its records', async function() {
    const fixture = broker();
    let closed = 0;
    fixture.connection.close = () => { closed += 1; return Promise.resolve(); };
    const sink = amqpSink('amqp://localhost', {connect: () => { return Promise.resolve(fixture.connection); },
      confirmTimeoutMs: 15, retryMs: 10000});
    await sink.start();
    await assert.rejects(sink.write([record]), /timed out/u);
    await new Promise((resolve) => { setImmediate(resolve); });
    assert.equal(sink.active(), false);
    assert.equal(closed, 1);
    assert.equal(fixture.sent.length, 1);
    await sink.stop();
  });
  it('bounds the number of outstanding confirmations', async function() {
    const fixture = broker();
    const sink = amqpSink('amqp://localhost', {connect: () => { return Promise.resolve(fixture.connection); }, maxPending: 1});
    await sink.start();
    const first = sink.write([record]);
    await assert.rejects(sink.write([record]), /backpressure/u);
    fixture.confirmations[0](null);
    await first;
    await sink.stop();
  });

});

it('mandatory AMQP publications reject correlated returns before confirms', async () => {
  const fake = broker();
  const sent = [];
  fake.channel.publish = (exchange, routingKey, body, options, confirm) => {
    sent.push({ options, confirm });
    return true;
  };
  const sink = amqpSink('amqp://test', { connect() { return Promise.resolve(fake.connection); } });
  await sink.start();
  const first = sink.write([{ ...record, options: { mandatory: true, messageId: 'event-one', headers: { eventId: 'event-one' } } }]);
  const rejected = assert.rejects(first, /unroutable|returned/iu);
  const second = sink.write([{ ...record, options: { mandatory: true, messageId: 'event-one' } }]);
  assert.equal(sent[0].options.messageId, 'event-one');
  assert.equal(sent[1].options.messageId, 'event-one');
  assert.equal(sent[0].options.headers.eventId, 'event-one');
  assert.notEqual(sent[0].options.headers['x-source-to-sink-publish-id'], sent[1].options.headers['x-source-to-sink-publish-id']);
  fake.channel.emit('return', { properties: { messageId: 'event-one', headers: sent[0].options.headers }, fields: { replyText: 'NO_ROUTE' } });
  sent[0].confirm();
  sent[1].confirm();
  await rejected;
  await second;
  await sink.stop();
});

it('recovers after a timed out connection settles during a broker outage', async () => {
  const initial = broker();
  const recovered = broker();
  let rejected;
  let count = 0;
  const sink = amqpSink('amqp://test', { connectTimeoutMs: 25, retryMs: 5, connect() {
    count += 1;
    if (count === 1) { return Promise.resolve(initial.connection); }
    if (count === 2) { return new Promise((resolve, reject) => { rejected = reject; }); }
    return Promise.resolve(recovered.connection);
  } });
  await sink.start();
  initial.connection.emit('close');
  await new Promise((resolve) => { setTimeout(resolve, 60); });
  rejected(new Error('connect ETIMEDOUT'));
  await new Promise((resolve) => { setTimeout(resolve, 35); });
  const active = sink.active();
  await sink.stop();
  assert.equal(active, true, 'Sink stayed disconnected after the failed attempt settled');
});

it('retires a late connection before reconnecting after its deadline', async () => {
  const initial = broker();
  const late = broker();
  const recovered = broker();
  let complete;
  let count = 0;
  let closed = false;
  late.connection.close = async () => { closed = true; };
  const sink = amqpSink('amqp://test', { connectTimeoutMs: 20, retryMs: 5, connect() {
    count += 1;
    if (count === 1) { return Promise.resolve(initial.connection); }
    if (count === 2) { return new Promise((resolve) => { complete = resolve; }); }
    return Promise.resolve(recovered.connection);
  } });
  await sink.start();
  initial.connection.emit('close');
  await new Promise((resolve) => { setTimeout(resolve, 50); });
  complete(late.connection);
  await new Promise((resolve) => { setTimeout(resolve, 30); });
  const result = { closed, active: sink.active() };
  await sink.stop();
  assert.deepEqual(result, { closed: true, active: true }, 'Late connection survived or recovery failed');
});

it('cannot reuse a timed out sink when retiring its late connection fails', async () => {
  const initial = broker();
  const late = broker();
  const recovered = broker();
  let complete;
  let count = 0;
  late.connection.close = async () => { throw new Error('uncertain cleanup'); };
  const sink = amqpSink('amqp://test', { connectTimeoutMs: 15, retryMs: 5, connect() {
    count += 1;
    if (count === 1) { return Promise.resolve(initial.connection); }
    if (count === 2) { return new Promise((resolve) => { complete = resolve; }); }
    return Promise.resolve(recovered.connection);
  } });
  await sink.start();
  initial.connection.emit('close');
  await new Promise(resolve => { setTimeout(resolve, 45); });
  complete(late.connection);
  await new Promise(resolve => { setTimeout(resolve, 30); });
  const refused = await sink.start().then(() => { return false; }, () => { return true; });
  await sink.stop().catch(() => {});
  assert.equal(refused, true, 'Sink reused a connection after uncertain cleanup');
});

describe('recipient topology before publisher acceptance', () => {
  it('declares durable recipient queue and completes its binding before becoming active', async () => {
    const fixture = broker();
    let release;
    fixture.channel.assertQueue = (name, options) => { fixture.sent.push(['queue', name, options]); return Promise.resolve(); };
    fixture.channel.bindQueue = (queue, exchange, pattern) => {
      fixture.sent.push(['binding', queue, exchange, pattern]);
      return new Promise((resolve) => { release = resolve; });
    };
    const sink = amqpSink('amqp://localhost', { connect() { return Promise.resolve(fixture.connection); },
      exchanges: [{ name: 'events', type: 'topic' }], queues: [{ name: 'local.history', options: { durable: true, autoDelete: false } }],
      bindings: [{ queue: 'local.history', exchange: 'events', pattern: 'line.#' }] });
    try {
      const starting = sink.start();
      await new Promise((resolve) => { setImmediate(resolve); });
      assert.equal(sink.active(), false);
      await assert.rejects(sink.write([record]), /not connected/u);
      assert.deepEqual(fixture.sent.map((row) => { return row[0]; }), ['exchange', 'queue', 'binding']);
      release(); await starting;
      assert.equal(sink.active(), true);
    } finally { release?.(); await sink.stop(); }
  });
});

it('reconnects after a disconnected publisher cannot finish the closing handshake', async () => {
    const lost = broker();
    const recovered = broker();
    let attempts = 0;
    let destroyed = 0;
    lost.channel.close = () => { return new Promise(() => {}); };
    lost.connection.connection = { stream: { destroy() { destroyed += 1; } } };
    const sink = amqpSink('amqp://test', {
        retryMs: 5, stopTimeoutMs: 15,
        async connect() { attempts += 1; return attempts === 1 ? lost.connection : recovered.connection; }
    });
    try {
        await sink.start();
        const pending = sink.write([record]);
        lost.connection.emit('close');
        await assert.rejects(pending, /AMQP connection closed/u);
        await new Promise((resolve) => { setTimeout(resolve, 85); });
        assert.ok(destroyed >= 1);
        assert.equal(attempts, 2, 'The same running publisher must reconnect after bounded cleanup');
        assert.equal(sink.active(), true);
        assert.equal(recovered.sent.length, 0, 'Uncertain publications belong to the source for retry');
        const sent = sink.write([record]);
        recovered.confirmations[0]();
        await sent;
    } finally { await sink.stop(); }
});

it('bounds a connect attempt even when its promise never settles', async () => {
    const recovered = broker();
    let attempts = 0;
    let firstSignal;
    let late;
    const sink = amqpSink('amqp://test', {
        retryMs: 5, connectTimeoutMs: 15,
        connect(url, { signal }) {
            attempts += 1;
            if (attempts === 1) {
                firstSignal = signal;
                return new Promise((resolve) => { late = resolve; });
            }
            return Promise.resolve(recovered.connection);
        }
    });
    try {
        await assert.rejects(sink.start(), /timed out/u);
        await new Promise((resolve) => { setTimeout(resolve, 55); });
        assert.equal(attempts, 2);
        assert.equal(firstSignal.aborted, true);
        late(broker().connection);
        await new Promise((resolve) => { setImmediate(resolve); });
        const sent = sink.write([record]);
        recovered.confirmations[0]();
        await sent;
    } finally { await sink.stop(); }
});

it('observes a socket closure without an AMQP model close and fences the failed publisher', async () => {
    const lost = broker();
    const recovered = broker();
    const transport = Object.assign(new EventEmitter(), { destroyed: false });
    let modelClosed = 0;
    lost.connection.connection = { stream: transport, onSocketError(error) {
        modelClosed += 1;
        lost.connection.emit('error', error);
    } };
    let attempts = 0;
    const sink = amqpSink('amqp://test', {
        retryMs: 5, async connect() { attempts += 1; return attempts === 1 ? lost.connection : recovered.connection; }
    });
    try {
        await sink.start();
        const pending = sink.write([record]);
        transport.destroyed = true;
        transport.emit('close');
        assert.equal(modelClosed, 1);
        await assert.rejects(pending, { code: 'AMQP_DISCONNECTED' });
        await new Promise((resolve) => { setTimeout(resolve, 40); });
        assert.equal(attempts, 2);
        assert.equal(sink.active(), true);
        assert.deepEqual(recovered.sent, []);
    } finally { await sink.stop(); }
});
