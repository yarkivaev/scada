import assert from 'node:assert/strict';
import { compile, create, replay, revision, shadowStep } from '@yarkivaev/scada/dsl';

// Integrate excess absolute deviation from a changing reference, reset on silence.
const exposure = `source exposure per machine
input sensor: series<number>
input baseline: series<number>
input reset: series<bit>
output dose: series<number> hold
param tolerance = 2
state total = 0
state start: instant? = none
timer stale
on reset as r:
    if r.value == 1:
        total = 0
        start = none
        cancel stale
on sensor as p:
    target = latest(baseline, at=p.time)
    if target exists:
        if start exists:
            seconds = (p.time - start) / 1 s
            total = total + max(0, abs(p.value - target) - tolerance) * seconds
            emit dose(floor(total)) at p.time key p.offset
        start = p.time
        arm stale strictly_after p.time + 5 s
on stale:
    total = 0
    start = none
    emit dose(total) at now() key millis(now())`;

function sample(offset, time, value, input = 'sensor') {
  return { input, offset, time, value };
}

describe('Numeric stream programs', () => {
  it('integrates two channels across a restart with a strict timeout and reset', () => {
    const model = compile(exposure);
    const events = [
      sample(0, 0, 7),
      sample(1, 1, 20, 'baseline'),
      sample(2, 2, 20),
      sample(3, 1502, 15),
      sample(4, 1600, 10, 'baseline'),
      sample(5, 6502, 14),
      sample(6, 11503, 13),
      sample(7, 12000, 1, 'reset'),
      sample(8, 18000, 40),
    ];
    const first = replay(model, 'rack', events.slice(0, 3));
    const next = shadowStep(model, 'rack', first.checkpoint, events[3], {
      output: [['number:rack:3', 1502, 4, '1']],
    });
    assert.equal(next.status, 'match');
    const tail = replay(model, 'rack', events.slice(4), next.checkpoint);
    assert.deepEqual(tail.checkpoint, replay(model, 'rack', events).checkpoint);
    assert.deepEqual(tail.rows.map(({ key, time, value }) => {
      return [key, time, value];
    }), [
      ['number:rack:5', 6502, 14],
      ['number:rack:11503', 11503, 0],
    ]);
  });

  it('rejects invalid units, repeated handlers and non-finite data atomically', () => {
    for (const invalid of [
      exposure.replace('1 s', '1'),
      exposure.replace('key p.offset', 'key p.time'),
      exposure.replace('on reset', 'on sensor'),
      exposure.replace('series<bit>', 'series<mm>'),
    ]) {
      assert.throws(() => {
        compile(invalid);
      });
    }
    const worker = create(compile(exposure.replace('key p.offset', 'key 0.5')), 'rack');
    worker.step(sample(0, 1, 0, 'baseline'));
    worker.step(sample(1, 2, 0));
    const before = worker.checkpoint();
    for (const value of [null, '1', Infinity, 1]) {
      assert.throws(() => {
        worker.step(sample(2, 3, value));
      }, /finite number|numeric key/u);
      assert.deepEqual(worker.checkpoint(), before);
    }
  });
});

// An unrelated algorithm delivered solely as source, with the same host API.
describe('One-sided cumulative sum', () => {
  it('detects sustained drift and retracts it after a historic correction', () => {
    const model = compile(`source drift per machine
input reading: series<number>
output crossing: series<number> hold
param target = 10
param slack = 1
param threshold = 5
state score = 0
on reading as p:
    score = max(0, score + p.value - target - slack)
    if score >= threshold:
        emit crossing(score) at p.time key millis(p.time)
        score = 0`);
    const events = [14, 6, 13, 12, 13, 13].map((value, index) => {
      return sample(index, index * 10, value, 'reading');
    });
    const { view } = revision(model, 'rack', events);
    assert.equal(view.rows.length, 1);
    assert.equal(view.rows[0].time, 40);
    assert.equal(view.rows[0].value, 5);
    events[3].value = 8;
    const { changes } = revision(model, 'rack', events, { before: view });
    assert.deepEqual(changes.remove, view.rows);
    assert.deepEqual(changes.upsert, []);
  });
});
