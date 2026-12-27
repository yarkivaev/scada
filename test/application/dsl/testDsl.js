import assert from 'node:assert/strict';
import { compile, create, revision, shadowStep } from '@yarkivaev/scada/dsl';

const source = `source inventory per machine
input moves: events<Movement>
output total: series<t> hold
state stock = 0 t
on moves as move:
    match move.action:
        receive => stock = stock + move.amount
        issue => stock = stock - move.amount
    emit total(stock) at move.time key move.id`;
const movement = {
  name: 'Movement',
  actions: ['receive', 'issue'],
  validate: (e) => {
    return e.amount > 0;
  },
};
const event = { input: 'moves', time: 1, offset: 0, action: 'receive', unit: 't', amount: 3, id: 'a' };
describe('Event DSL', () => {
  it('requires a matching host operation schema and exhaustive dispatch', () => {
    assert.throws(() => {
      return compile(source);
    }, /operation type/u);
    assert.throws(() => {
      return compile(source, {}, { ...movement, actions: [...movement.actions, 'reset'] });
    }, /Incomplete/u);
    assert.throws(() => {
      return compile(source.replace('move.amount', 'move.constructor'), {}, movement);
    }, /Line/u);
  });
  it('resumes without duplicating results or committing invalid input', () => {
    const model = compile(source, {}, movement);
    const first = shadowStep(model, 'rack', null, event, { output: [['a', 1, 3, 't']] });
    assert.equal(first.status, 'match');
    assert.equal(shadowStep(model, 'rack', first.checkpoint, event).status, 'duplicate');
    const worker = create(model, 'rack', first.checkpoint);
    assert.throws(() => {
      return worker.step({ ...event, offset: 1, amount: -1 });
    }, /Invalid operation/u);
    assert.deepEqual(worker.checkpoint(), first.checkpoint);
    assert.equal(worker.step({ ...event, offset: 1, action: 'issue', id: 'b' })[0].value, 0);
    assert.throws(() => {
      return create(model, 'other', first.checkpoint);
    }, /checkpoint/u);
  });
  it('retracts deleted logical results on revision', () => {
    const model = compile(source, {}, movement);
    const { view } = revision(model, 'rack', [event]);
    assert.deepEqual(revision(model, 'rack', [], { before: view }).changes.remove, view.rows);
  });
});

describe('Series and timers', () => {
  it('retains the first peak across a restart and closes after a strict gap', () => {
    const model = compile(`source sensor per machine
input reading: series<°C>
output peak: events<Temperature>
param gap = 2 s
on close(session(reading, gap > gap)) as samples:
    point = argmax(samples, by=value, ties=first)
    emit peak(point.value) at point.time key (machine, point.time)`);
    const worker = create(model, 'rack');
    worker.step({ input: 'reading', time: 0, offset: 0, value: 32 });
    worker.step({ input: 'reading', time: 1, offset: 1, value: 32 });
    const next = create(model, 'rack', worker.checkpoint());
    assert.equal(next.deadline, 2002);
    assert.deepEqual(next.step({ input: '$tick', time: 2001, offset: 2 }), []);
    assert.equal(next.step({ input: '$tick', time: 2002, offset: 3 })[0].time, 0);
  });
  it('marks a provisional interval on the first tick after the timer', () => {
    const model = compile(`source switchboard per machine
input gate: series<bit>
output active: timeline<on, off>
state prev: {time: instant, dn: mm?, limit: duration?}? = none
input size: series<mm>
timer idle
on rise(gate) as pulse:
    mark active(on) at pulse.time
    prev = {time: pulse.time, dn: latest(size, at=pulse.time), limit: none}
    arm idle strictly_after pulse.time + 1 s
on idle:
    if prev exists:
        mark active(off) at prev.time provisional`);
    const worker = create(model, 'rack');
    worker.step({input: 'gate', value: 0, time: 1, offset: 0});
    worker.step({input: 'gate', value: 1, time: 2, offset: 1});
    assert.equal(worker.deadline, 1003);
    const [preview] = worker.step({input: '$tick', time: 1003, offset: 2});
    assert.equal(preview.kind, 'preview');
    assert.equal(preview.start, 2);
  });
});
