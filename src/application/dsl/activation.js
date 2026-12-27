import { create } from './runtime.js';
import { requireThat as check } from './expression.js';

async function warm(binding, history) {
  const { id, machine, model } = binding;
  const { seed, events, through, complete } = await history(id, model.version);
  check(complete === true && Number.isSafeInteger(through) && through >= 0, 'Incomplete history');
  const worker = create(model, machine, seed);
  for (const event of events) {
    worker.step(event);
  }
  check(worker.checkpoint().state.offset === through, `Incomplete replay for ${id}`);
  return [id, worker];
}

function caughtUp(current, next) {
  for (const [id, worker] of current) {
    const before = worker.checkpoint().state;
    const after = next.get(id).checkpoint().state;
    check(after.offset >= before.offset && after.time >= before.time &&
      (after.offset !== before.offset || after.last === before.last), 'History changed during warm-up');
  }
}

async function stage(catalog, history, head) {
  const { models } = await catalog.load(head.version);
  const next = new Map(await Promise.all(Array.from(models.values(), (binding) => {
    return warm(binding, history);
  })));
  check((await catalog.desired())?.etag === head.etag, 'Publication changed during warm-up');
  return next;
}

// One instance per process and authoritative journal group. No callbacks across the swap.
export function activation(catalog, history) {
  const state = { active: null, requested: null, pending: false, failure: null };
  let workers = new Map();
  function install(version, next) {
    caughtUp(workers, next);
    workers = next;
    state.active = version;
  }
  function get(id) {
    check(workers.has(id), 'Inactive binding');
    return workers.get(id);
  }
  async function refresh() {
    check(!state.pending, 'Refresh in progress');
    state.pending = true;
    try {
      const head = await catalog.desired();
      Object.assign(state, { requested: head?.version ?? null });
      check(head, 'No desired release');
      if (state.active !== head.version) {
        install(head.version, await stage(catalog, history, head));
      }
      Object.assign(state, { failure: null });
    } catch (error) {
      Object.assign(state, { failure: error.message });
      throw error;
    } finally {
      Object.assign(state, { pending: false });
    }
  }
  return {
    refresh,
    step(id, event) {
      return get(id).step(event);
    },
    checkpoint(id) {
      return get(id).checkpoint();
    },
    deadline(id) {
      return get(id).deadline;
    },
    status() {
      return { ...state };
    },
  };
}
