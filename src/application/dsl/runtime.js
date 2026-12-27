import { digest } from './compiler.js';
import { requireThat as check } from './expression.js';
export { compile } from './compiler.js';

function validate(model, event) {
  const { time, offset, input, value } = event;
  check(Number.isSafeInteger(time) && time >= 0 && time <= 8640000000000000, 'Invalid UTC milliseconds');
  check(Number.isSafeInteger(offset) && offset >= 0, 'Invalid offset');
  if (input === '$tick') {
    return;
  }
  check(Object.hasOwn(model.inputs, input), `Unknown port ${input}`);
  switch (model.inputs[input]) {
    case model.operationType:
      check(
        typeof event.id === 'string' && event.id.length > 0 && event.id.length <= 256,
        'Invalid operation ID',
      );
      check(
        model.actions.includes(event.action) &&
          event.unit === 't' &&
          Number.isFinite(event.amount) &&
          model.validateOperation(event),
        'Invalid operation',
      );
      break;
    case 'series<number>':
      check(Number.isFinite(value), 'Expected finite number');
      break;
    case 'series<bit>':
      check(value === 0 || value === 1, 'Expected bit');
      break;
    case 'series<mm>':
      check(Number.isFinite(value) && value > 0, 'Expected positive diameter');
      break;
    case 'series<°C>':
      check(Number.isFinite(value), 'Expected temperature');
      break;
    default:
      throw Error('Invalid input type');
  }
}

export function create(model, machine, snapshot) {
  check(typeof machine === 'string' && /^[A-Za-z0-9_-]{1,80}$/u.test(machine), 'Invalid machine');
  const identity = { machine, source: model.name, version: model.version };
  let current = structuredClone(model.initial);
  if (snapshot) {
    const { checksum, ...body } = snapshot;
    check(
      body.machine === machine &&
        body.version === model.version &&
        body.source === model.name &&
        digest(body) === checksum,
      'Incompatible or damaged checkpoint',
    );
    current = structuredClone(body.state);
  }
  function checkpoint() {
    const body = { ...identity, state: structuredClone(current) };
    return { ...body, checksum: digest(body) };
  }
  function step(event) {
    check(event.machine === undefined || event.machine === machine, 'Wrong machine');
    validate(model, event);
    const { offset, time, input, value } = event;
    if (offset === current.offset && current.last === digest(event)) {
      return [];
    }
    check(offset > current.offset && time >= current.time, 'Unordered input: replay required');
    // Commit only after all handlers succeed, including any due timer.
    const state = structuredClone(current);
    const changes = [];
    function send(row) {
      changes.push({ ...identity, port: model.output, ...row });
    }
    function mark(name, start, provisional) {
      if (provisional) {
        state.provisional = start;
        send({ kind: 'preview', name, start, detectedAt: state.alarm });
        return;
      }
      const { open } = state;
      if (open?.name === name) {
        return;
      }
      if (open) {
        check(start >= open.start, 'Timeline goes backwards');
        if (start > open.start) {
          send({ kind: 'interval', ...open, end: start });
        }
      }
      state.open = { name, start };
      state.provisional = null;
    }
    function emit(resultValue, at, id) {
      check(Number.isFinite(resultValue) && Number.isSafeInteger(at), 'Invalid output');
      if (model.kind === 'number') {
        check(Number.isSafeInteger(id), 'Invalid numeric key');
        send({ kind: 'number', key: `number:${machine}:${id}`, time: at, value: resultValue, unit: '1' });
      } else if (model.kind === 'temp') {
        send({ kind: 'temp', key: `temp:${machine}:${id}`, time: at, value: resultValue, unit: 'C' });
      } else {
        send({ kind: 'mass', key: id, time: at, value: resultValue, unit: 't' });
      }
    }
    function invoke(kind, arg, at) {
      const handler = model.handlers[kind];
      const locals = new Map(Object.entries(model.params));
      if (handler.arg) {
        locals.set(handler.arg, arg);
      }
      handler.run({ state, locals, emit, mark, time: at });
    }
    if (state.alarm !== null && time >= state.alarm) {
      const due = state.alarm;
      invoke('timer', null, due);
      if (state.alarm === due) {
        state.alarm = null;
      }
    }
    if (state.batch && time - state.batch.last > model.quiet) {
      invoke('session', state.batch, time);
      state.batch = null;
    }
    if (input !== '$tick') {
      const old = state.inputs[input];
      if (model.inputs[input] === model.operationType) {
        invoke('event', event, time);
      } else {
        state.inputs[input] = value;
      }
      const sample = `sample:${input}`;
      if (model.handlers[sample]) {
        invoke(sample, { time, offset, value }, time);
      }
      if (model.handlers.session?.channel === input) {
        state.batch ??= { length: 0, peak: { value, time } };
        const b = state.batch;
        b.length += 1;
        check(b.length <= 10000, 'Session capacity exceeded');
        if (value > b.peak.value) {
          b.peak = { value, time };
        }
        b.last = time;
      }
      if (model.handlers.rise?.channel === input && old === 0 && value === 1) {
        invoke('rise', { time }, time);
      }
    }
    state.time = time;
    state.offset = offset;
    state.last = digest(event);
    current = state;
    return changes;
  }
  return {
    step,
    checkpoint,
    get deadline() {
      return current.batch ? current.batch.last + model.quiet + 1 : current.alarm;
    },
  };
}

// Rebuild a canonical, ordered slice. The caller owns the immutable input log.
export function replay(model, machine, events, seed) {
  const worker = create(model, machine, seed);
  const rows = [];
  for (const event of events) {
    rows.push(
      ...worker.step(event).filter((x) => {
        return x.kind !== 'preview';
      }),
    );
  }
  const checkpoint = worker.checkpoint();
  const { open, provisional } = checkpoint.state;
  return { rows, open, provisional, checkpoint };
}
export function diff(before, after) {
  check(
    before.checkpoint.machine === after.checkpoint.machine &&
      before.checkpoint.source === after.checkpoint.source,
    'Different streams',
  );
  function indexed(rows) {
    const matched = new Map(
      rows.map((r) => {
        return [r.key ?? r.start, r];
      }),
    );
    check(matched.size === rows.length, 'Duplicate logical result');
    return matched;
  }
  const old = indexed(before.rows);
  const now = indexed(after.rows);
  return {
    remove: before.rows.filter((r) => {
      return !now.has(r.key ?? r.start);
    }),
    upsert: after.rows.filter((r) => {
      return digest(r) !== digest(old.get(r.key ?? r.start) ?? null);
    }),
    open: after.open,
    provisional: after.provisional,
  };
}

// A revision is an authoritative replacement of the affected input slice.
// Never merge an old seed with a slice that invalidates its history.
export function revision(model, machine, events, { seed, before } = {}) {
  check(Array.isArray(events) && events.length <= 100000, 'Revision input limit exceeded');
  const base = seed?.state.offset ?? -1;
  if (before) {
    check(before.base === (seed?.checksum ?? null), 'Revisions need a common checkpoint');
  }
  const offsets = new Set();
  const ids = new Set();
  for (const e of events) {
    validate(model, e);
    check(!offsets.has(e.offset) && e.offset > base, 'Duplicate or obsolete input order');
    offsets.add(e.offset);
    if (model.inputs[e.input] === model.operationType) {
      check(!ids.has(e.id), 'Resolve operation revisions before replay');
      ids.add(e.id);
    }
  }
  const sorted = events.slice().sort((a, b) => {
    return a.time - b.time || a.offset - b.offset;
  });
  // Logical positions are local to this revision; do not use them as broker cursors.
  const ordered = sorted.map((e, i) => {
    return { ...e, offset: base + 1 + i };
  });
  const view = { ...replay(model, machine, ordered, seed), base: seed?.checksum ?? null };
  return { view, changes: before ? diff(before, view) : null };
}
