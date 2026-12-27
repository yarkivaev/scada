import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { compile, digest } from './compiler.js';
import { requireThat as check } from './expression.js';

const limit = 1024 * 1024;
function fields(value, names) {
  check(value && Object.getPrototypeOf(value) === Object.prototype &&
    isDeepStrictEqual(Object.keys(value).sort(), names.split(' ').sort()), 'Invalid release fields');
}

function identifier(value) {
  check(typeof value === 'string' && /^[a-zA-Z0-9_-]{1,80}$/u.test(value), 'Invalid identifier');
  return value;
}

function key(version) {
  check(typeof version === 'string' && /^[a-f0-9]{64}$/u.test(version), 'Invalid release ID');
  return `releases/${version}.json`;
}

function resolve(binding, contract) {
  fields(binding, 'id machine source params');
  const { id, machine, source, params } = binding;
  check(contract && identifier(machine) === contract.machine, 'Unknown binding or machine');
  check(typeof source === 'string' && params && Object.getPrototypeOf(params) === Object.prototype,
    'Invalid source or parameters');
  const model = compile(source, params, contract.operation);
  const { name, inputs, output, kind } = model;
  check(isDeepStrictEqual({ name, inputs, output, kind }, contract.ports), `Incompatible ports for ${id}`);
  return { id, machine, model };
}

function prepare(draft, profile) {
  fields(draft, 'format profile bindings');
  check(draft.format === 1 && identifier(draft.profile) === profile.id, 'Incompatible DSL profile');
  check(Array.isArray(draft.bindings) && draft.bindings.length > 0 &&
    draft.bindings.length === profile.contracts.size, 'Incomplete release');
  const body = JSON.stringify(draft);
  check(Buffer.byteLength(body) <= limit, 'Release too large');
  const models = new Map();
  for (const binding of JSON.parse(body).bindings) {
    const id = identifier(binding.id);
    check(!models.has(id), 'Duplicate binding');
    models.set(id, resolve(binding, profile.contracts.get(id)));
  }
  return { version: digest(JSON.parse(body)), body, models };
}

export function publication(store, channel, profile) {
  const prefix = `dsl/v1/${identifier(channel)}/`;
  const pointer = `${prefix}desired.json`;
  async function desired() {
    const row = await store.read(pointer);
    if (!row) {
      return null;
    }
    const head = JSON.parse(row.body);
    fields(head, 'version previous revision');
    key(head.version);
    if (head.previous !== null) {
      key(head.previous);
    }
    check(row.etag && typeof row.etag === 'string' && row.etag !== '*', 'Missing conditional token');
    return { ...head, etag: row.etag };
  }
  async function load(version) {
    const row = await store.read(prefix + key(version));
    check(row && Buffer.byteLength(row.body) <= limit, 'Missing or oversized release');
    const result = prepare(JSON.parse(row.body), profile);
    check(result.version === version, 'Release checksum mismatch');
    return result;
  }
  async function select(version, expected) {
    const current = await desired();
    check((current?.etag ?? null) === expected, 'Stale publication');
    await load(version);
    const head = { version, previous: current?.version ?? null, revision: randomUUID() };
    await store.write(pointer, JSON.stringify(head), expected);
    return head;
  }
  async function publish(draft, expected) {
    const { version, body } = prepare(draft, profile);
    const path = prefix + key(version);
    if (!await store.read(path)) {
      await store.write(path, body, null);
    }
    return select(version, expected);
  }
  return { desired, load, publish, select, validate(draft) {
    return prepare(draft, profile).version;
  }, async edit(version) {
    return JSON.parse((await load(version)).body);
  } };
}
