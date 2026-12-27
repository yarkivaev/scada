import assert from 'node:assert/strict';
import { activation, publication, s3ReleaseStore } from '@yarkivaev/scada/dsl';

const source = `source heat per machine
input probe: series<°C>
output temp: events<Temperature>
param quiet = 30 s
param minimum = 1
param floor = 1000 °C
on close(session(probe, gap > quiet)) as batch:
    if count(batch) < minimum:
        return
    peak = argmax(batch, by=value, ties=first)
    if peak.value >= floor:
        emit temp(peak.value) at peak.time key (machine, peak.time)`;
const ports = { name: 'heat', inputs: { probe: 'series<°C>' }, output: 'temp', kind: 'temp' };
const ids = ['a', 'b'];
function draft(quiet = 100) {
  return { format: 1, profile: 'line-v1', bindings: ids.map((id) => {
    return { id, machine: id, source, params: { quiet } };
  }) };
}
function fixture() {
  const files = new Map();
  let seq = 0;
  const store = {
    read(path) {
      return files.get(path);
    },
    write(path, body, expected) {
      assert.equal(files.get(path)?.etag ?? null, expected, 'Conflict');
      seq += 1;
      files.set(path, { body, etag: String(seq) });
    },
  };
  const contracts = new Map(ids.map((id) => {
    return [id, { machine: id, ports }];
  }));
  const catalog = publication(store, 'cell', { id: 'line-v1', contracts });
  return { catalog, files };
}
const sample = { input: 'probe', value: 1050, time: 10, offset: 1 };
function history() {
  return { complete: true, through: 1, events: [sample] };
}

describe('DSL release channel', () => {
  it('validates the entire trusted binding set and effective parameters before upload', async () => {
    const { catalog, files } = fixture();
    await Promise.all([{ id: 'b' }, { machine: 'c' }, { params: { quiet: -1 } },
      { source: source.replace('heat', 'other') }, { extra: 1 }].map((patch) => {
      const candidate = draft();
      Object.assign(candidate.bindings[0], patch);
      return assert.rejects(catalog.publish(candidate, null));
    }));
    assert.throws(() => {
      return catalog.validate({ ...draft(), profile: 'future' });
    }, /profile/u);
    assert.equal(files.size, 0);
  });

  it('warms every binding, keeps state on no-op, and rolls back through a fresh revision', async () => {
    const { catalog } = fixture();
    const node = activation(catalog, history);
    const first = await catalog.publish(draft(), null);
    await node.refresh();
    assert.equal(node.deadline('a'), 111);
    const initial = await catalog.desired();
    const edited = await catalog.edit(first.version);
    edited.bindings[1].params.quiet = 200;
    await catalog.publish(edited, initial.etag);
    await node.refresh();
    assert.equal(node.deadline('a'), 111);
    assert.equal(node.deadline('b'), 211);
    const head = await catalog.desired();
    await catalog.select(head.previous, head.etag);
    await node.refresh();
    assert.equal(node.deadline('b'), 111);
    assert.equal(node.status().active, first.version);
    await assert.rejects(catalog.publish(edited, initial.etag), /Stale/u);
    node.step('a', { ...sample, time: 30, offset: 2 });
    await node.refresh();
    assert.equal(node.deadline('a'), 131);
  });

  it('keeps the old group on a partial replay, concurrent input or corrupted package', async () => {
    const { catalog, files } = fixture();
    let replay = history;
    const node = activation(catalog, (id) => {
      return replay(id);
    });
    const first = await catalog.publish(draft(), null);
    await node.refresh();
    const second = await catalog.publish(draft(500), (await catalog.desired()).etag);
    replay = (id) => {
      return { ...history(), complete: id === 'a' };
    };
    await assert.rejects(node.refresh(), /Incomplete/u);
    replay = () => {
      node.step('a', { ...sample, time: 20, offset: 2 });
      return history();
    };
    await assert.rejects(node.refresh(), /History changed/u);
    files.get(`dsl/v1/cell/releases/${second.version}.json`).body = JSON.stringify(draft());
    await assert.rejects(node.refresh(), /checksum/u);
    assert.equal(node.status().requested, second.version);
    assert.equal(node.status().active, first.version);
    assert.equal(node.deadline('b'), 111);
    assert.equal(node.checkpoint('a').state.offset, 2);
  });

  it('rejects a superseded release even during initial activation', async () => {
    const { catalog } = fixture();
    await catalog.publish(draft(), null);
    const node = activation(catalog, async (id) => {
      if (id === 'a') {
        await catalog.publish(draft(300), (await catalog.desired()).etag);
      }
      return history();
    });
    await assert.rejects(node.refresh(), /Publication changed/u);
    assert.equal(node.status().active, null);
  });

  it('uses conditional S3 writes and distinguishes absence from access failure', async () => {
    const calls = [];
    const client = { async send(command) {
      calls.push(command);
      if (!command.Body) {
        throw Object.assign(Error('read failed'), { name: command.Key });
      }
    } };
    const store = s3ReleaseStore(client, 'configs', { GetObjectCommand: Object, PutObjectCommand: Object });
    await store.write('file', '{}', null);
    await store.write('pointer', '{}', '"prior"');
    assert.equal(calls[0].IfNoneMatch, '*');
    assert.equal(calls[1].IfMatch, '"prior"');
    assert.equal(await store.read('NoSuchKey'), null);
    await assert.rejects(store.read('AccessDenied'), /read failed/u);
  });
});
