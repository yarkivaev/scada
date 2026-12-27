// The host provides a single, normalized input and the trusted result at the same position.
// No storage or publishing authority is passed to the interpreter.
import { isDeepStrictEqual } from 'node:util';
import { digest } from './compiler.js';
import { requireThat as check } from './expression.js';
import { create } from './runtime.js';

export function projection(model, worker, changes, checkpoint) {
  const output = changes
    .filter((x) => {
      return x.kind !== 'preview';
    })
    .map((r) => {
      if (r.kind === 'interval') {
        return [r.name, r.start, r.end];
      }
      return [r.key, r.time, r.value, r.unit];
    });
  if (model.kind !== 'timeline') {
    return { output };
  }
  const { open, provisional } = checkpoint.state;
  return {
    output,
    open,
    provisional,
    deadline: worker.deadline,
    previews: changes
      .filter((x) => {
        return x.kind === 'preview';
      })
      .map((x) => {
        return [x.start, x.detectedAt];
      }),
  };
}

export function shadowStep(model, machine, saved, event, expected = null) {
  check(expected === null || Array.isArray(expected?.output), 'Reference must include output');
  const worker = create(model, machine, saved ?? undefined);
  const changes = worker.step(event);
  // A retry after a committed offset must not produce a second mismatch.
  if (saved && event.offset === saved.state.offset) {
    return { status: 'duplicate', checkpoint: saved };
  }
  const checkpoint = worker.checkpoint();
  const actual = projection(model, worker, changes, checkpoint);
  let status = 'unverified';
  if (expected !== null) {
    status = isDeepStrictEqual(actual, expected) ? 'match' : 'mismatch';
  }
  return {
    status,
    checkpoint,
    actual,
    evidence:
      status === 'mismatch'
        ? {
            machine,
            version: model.version,
            offset: event.offset,
            inputDigest: digest(event),
            expected,
            actual,
          }
        : null,
  };
}
