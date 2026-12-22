import assert from 'node:assert/strict';
import { etcdSegmentStore, segmentAuthority } from '../../../src/application/segmentState/index.js';
import memoryEtcd from '../../helpers/memoryEtcd.js';

const targetId = 'oven/phase';
const request = { targetId, commandId: 'first' };
function fixture() {
    const etcd = memoryEtcd();
    const known = new Map();
    const records = new Map();
    async function call(path, data) {
        if (data.range_end) {
            const kvs = [...known.values()].filter(row => {
                return Buffer.from(row.key, 'base64').toString().startsWith(Buffer.from(data.key, 'base64').toString());
            });
            return { kvs, count: String(kvs.length) };
        }
        const result = await etcd.call(path, data);
        if (result.succeeded) {
            for (const { request_put: put, request_delete_range: remove } of data.success) {
                if (put) { known.set(put.key, { ...put, mod_revision: result.header.revision }); }
                if (remove) { known.delete(remove.key); }
            }
        }
        return result;
    }
    const commandArchive = {
        save(root, previous, token, entries) {
            for (const { key, value } of entries) { records.set(key, JSON.parse(Buffer.from(value, 'base64').toString())); }
        },
        read(key) { return records.get(key) ?? null; }
    };
    const open = () => { return etcdSegmentStore(call, { commandArchive }); };
    return { call, open, commandArchive, store: open() };
}

describe('archived segment commands', () => {
    it('replays prepared results after restart and refuses unconfigured or unavailable archives', async () => {
        const { store, open, call, commandArchive } = fixture();
        await store.prepareCommand(request, () => { return { position: 1 }; });
        await store.prepareCommand({ ...request, commandId: 'second' }, () => { return { position: 2 }; });
        assert.equal(await store.retireCommands(targetId, 'prepared', 1), 1);
        assert.equal(await store.retireCommands(targetId, 'prepared', 1), 0);
        assert.deepEqual(await open().prepareCommand(request, assert.fail), { position: 1 });
        await assert.rejects(open().readPreparedCommand({ ...request, change: true }), { code: 'COMMAND_ID_REUSED' });
        await assert.rejects(etcdSegmentStore(call).prepareCommand(request, assert.fail), /archive required/u);
        commandArchive.read = () => { throw new Error('unavailable'); };
        await assert.rejects(open().prepareCommand(request, assert.fail), /unavailable/u);
    });
    it('replays a receipt without creating a second segment and retains it after a failed save', async () => {
        const { store, open, commandArchive } = fixture();
        const writer = await store.claimTarget(targetId);
        const authority = segmentAuthority(store);
        const command = { ...request, expectedRevision: 0, segments: [{ start: 100, end: 200, state: 'off' }] };
        const first = await authority.commit(command, { writer });
        await authority.commit({ ...request, commandId: 'second', expectedRevision: 1,
            segments: [{ start: 200, end: 300, state: 'on' }] }, { writer });
        const { save } = commandArchive;
        commandArchive.save = () => { throw new Error('disk full'); };
        await assert.rejects(store.retireCommands(targetId, 'receipts', 1), /disk full/u);
        assert.deepEqual(await authority.commit(command, { writer }), first);
        commandArchive.save = save;
        assert.equal(await store.retireCommands(targetId, 'receipts', 1), 1);
        assert.deepEqual(await segmentAuthority(open()).commit(command, { writer }), first);
        assert.equal((await store.readTarget(targetId)).revision, 2);
    });
    it('fences an admission racing the first archival batch', async () => {
        const { store } = fixture();
        const outcome = await store.prepareCommand(request, async () => {
            await store.prepareCommand(request, () => { return { winner: true }; });
            await store.prepareCommand({ ...request, commandId: 'next' }, () => { return { next: true }; });
            await store.retireCommands(targetId, 'prepared', 1);
            return { winner: false };
        });
        assert.deepEqual(outcome, { winner: true });
    });
});
