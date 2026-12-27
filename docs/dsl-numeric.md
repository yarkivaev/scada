# Numeric stream programs

Use the public `@yarkivaev/scada/dsl` compile, create, replay, shadowStep and
revision functions. Each program has one output, any number of numeric or bit
inputs, and at least one sample handler. The host defines units and supplies
ordered, normalized samples. A bit has numeric value 0 or 1.

```
source drift per machine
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
        score = 0
```

This one-sided cumulative sum detects persistent positive deviations. For
readings 14, 6, 13, 12, 13, 13 the score crosses 5 on the fifth reading.
The [executable examples](../test/application/dsl/testNumeric.js) also cover
a two-sensor integral with a reset input, timeout and checkpoint recovery.

- Send `{input, time, offset, value}` with UTC milliseconds, increasing
  integer offsets and finite values. Sample handlers see `p.time` (instant),
  `p.offset` and `p.value` (numbers). Bind another channel with
  `input gate: series<bit>`. Use `latest(gate, at=p.time)` for the current
  value and guard it with `exists` before arithmetic. A channel can update
  its latest value without a handler.
- Declare `state start: instant? = none`. After `start = p.time`, compute
  seconds with `(p.time - start) / 1 s`. Clear with `start = none`.
  Numeric operations include floor, abs, min and max. Use millis to convert
  an instant to a number for calendar arithmetic.
- One optional timer can be armed with `arm stale strictly_after p.time + 5 s`.
  Advance event time with samples or a $tick. The timer runs before a sample
  at or after the deadline. Inside the timer now() is the deadline, independent
  of wall time. Cancel it with `cancel stale`.
- Publication port kind is `number`. Each emit returns a numeric row with
  unit `1` and key `number:<machine>:<safe integer>`. Choose a unique
  stable integer per logical result within a source. A timestamp works only
  for distinct times. Revision renumbers offsets, so offset keys can change
  when history is inserted. Shadow output contains [key, time, value, unit].
