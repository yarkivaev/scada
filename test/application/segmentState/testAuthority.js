import assert from 'node:assert/strict';
import { segmentAuthority, etcdSegmentStore } from '../../../src/application/segmentState/index.js';
import memoryEtcd from '../../helpers/memoryEtcd.js';

const targetId = 'kiln/phase';
const stop = { start: 1000, end: 2000, state: 'off' };

function change(commandId, expectedRevision, segments = [], rest = {}) {
    return { targetId, commandId, expectedRevision, segments, ...rest };
}

async function setup() {
    const etcd = memoryEtcd();
    const store = etcdSegmentStore(etcd.call);
    const authority = segmentAuthority(store);
    const writer = await store.claimTarget(targetId);
    return { etcd, store, authority, writer };
}

describe('segment state authority', () => {
    it('replays a point and the next open phase exactly once after writer handoff', async () => {
        const { etcd, store, authority, writer } = await setup();
        const { segmentIds: [id] } = await authority.commit(
            change('observed first', 0, [{ start: 1000, end: null, state: 'on', data: { tags: ['heat'] } }]), { writer });
        const point = { segmentId: id, expectedRevision: 1, start: 1000, end: null, state: 'on', data: { phaseObservation: true } };
        const next = { start: 40000, end: null, state: 'off' };
        await assert.rejects(authority.commit(change('empty interval', 1, [{ ...point, end: 1000 }, next]), { writer }),
            { code: 'INVALID_INTERVAL' });
        assert.equal((await authority.readTarget(targetId)).revision, 1);
        const updated = change('save point', 1, [point, next], { checkpoint: { input: 42 } });
        const receipt = await authority.commit(updated, { writer });
        etcd.revoke(writer.lease);
        const successor = await store.claimTarget(targetId);
        assert.deepEqual(await authority.commit(updated, { writer: successor }), receipt);
        assert.deepEqual((await authority.readSegment(targetId, id)).data, { tags: ['heat'], phaseObservation: true });
        assert.deepEqual(await authority.readTarget(targetId), { revision: 2, checkpoint: { input: 42 } });
        const closed = { ...next, segmentId: receipt.segmentIds[1], expectedRevision: 1, end: 42000 };
        assert.equal((await authority.commit(change('continue', 2, [closed]), { writer: successor })).position, 3);
    });
    it('keeps the catalog ID on a boundary correction and replays a receipt after handoff', async () => {
        const { etcd, store, authority, writer } = await setup();
        const add = change('add', 0, [stop], { checkpoint: { input: 12 } });
        const { segmentIds: [segmentId] } = await authority.commit(add, { writer });
        const shift = change('shift', 1, [{ ...stop, segmentId, expectedRevision: 1, start: 500 }]);
        const updated = await authority.commit(shift, { writer });
        assert.deepEqual(updated.segmentIds, [segmentId]);
        etcd.revoke(writer.lease);
        const successor = await store.claimTarget(targetId);
        assert.notEqual(successor.session, writer.session);
        assert.deepEqual(await authority.commit(shift, { writer: successor }), updated);
        assert.deepEqual(await authority.readTarget(targetId), { revision: 2, checkpoint: { input: 12 } });
        assert.deepEqual(await authority.readSegment(targetId, segmentId), { ...stop, start: 500, segmentId, revision: 2, predecessorIds: [], retired: false });
        assert.deepEqual((await authority.readChange(targetId, 2)).segments.map(row => { return row.segmentId; }), [segmentId]);
    });

    it('commits Stream recovery and catalog changes together under the same writer fence', async () => {
        const { etcd, store, authority, writer } = await setup();
        const checkpoint = {
            kind: 'rabbitmq-stream-recovery-v1', generation: 1, rulesVersion: 'phase-v1',
            warmupStart: 800, watermark: 2000,
            sources: [
                { sourceId: 'collector-a', incarnation: 'stream-a', replayOffset: '0', nextOffset: '10' },
                { sourceId: 'collector-b', incarnation: 'stream-b', replayOffset: '2', nextOffset: '20' },
                { sourceId: 'kiosk', incarnation: 'stream-kiosk', replayOffset: '0', nextOffset: '4' }
            ]
        };
        const proposal = change('snapshot-1', 0, [stop], { checkpoint });
        etcd.atCommit(() => { etcd.revoke(writer.lease); });
        await assert.rejects(authority.commit(proposal, { writer }), { code: 'CONFLICT' });
        assert.deepEqual(await authority.readTarget(targetId), { revision: 0, checkpoint: null });
        assert.equal(await authority.readChange(targetId, 1), null);
        const successor = await store.claimTarget(targetId);
        const snapshot = { ...proposal, checkpoint: { ...checkpoint, generation: 2 } };
        const accepted = await authority.commit(snapshot, { writer: successor });
        assert.deepEqual(await authority.commit(snapshot, { writer: successor }), accepted);
        assert.deepEqual(await authority.readTarget(targetId), { revision: 1, checkpoint: snapshot.checkpoint });
        assert.equal((await authority.readChange(targetId, 1)).segments[0].segmentId, accepted.segmentIds[0]);

        const backwards = { ...snapshot.checkpoint, sources: [
            ...checkpoint.sources.slice(0, 2), { ...checkpoint.sources[2], nextOffset: '3' }
        ] };
        await assert.rejects(authority.commit(change('rewind', 1, [], { checkpoint: backwards }), { writer: successor }),
            { code: 'INVALID_STREAM_RECOVERY_TRANSITION' });
        const recreated = { ...snapshot.checkpoint, sources: [
            ...checkpoint.sources.slice(0, 2), { ...checkpoint.sources[2], incarnation: 'new-kiosk-journal' }
        ] };
        await assert.rejects(authority.commit(change('recreated', 1, [], { checkpoint: recreated }), { writer: successor }),
            { code: 'INVALID_STREAM_RECOVERY_TRANSITION' });
        assert.deepEqual(await authority.readTarget(targetId), { revision: 1, checkpoint: snapshot.checkpoint });
    });

    it('changes the rules with a newer worker fence and keeps the original UUID and replay checkpoint', async () => {
        const { etcd, authority, writer } = await setup();
        const checkpoint = {
            kind: 'rabbitmq-stream-recovery-v1', generation: 1, rulesVersion: 'phase-v1',
            warmupStart: 800, watermark: 2000,
            sources: [{ sourceId: 'collector-a', incarnation: 'stream-a', replayOffset: '0',
                nextOffset: '10', lastAppliedEventId: 'point-9' }]
        };
        const { segmentIds: [segmentId] } = await authority.commit(
            change('first', 0, [{ ...stop, end: null }], { checkpoint }), { writer });
        const upgraded = { ...checkpoint, generation: 2, rulesVersion: 'phase-v2' };
        const request = change('upgrade', 1, [], { checkpoint: upgraded, previousRulesVersion: checkpoint.rulesVersion });
        const key = '/worker/assignment';
        const value = Buffer.from('new owner').toString('base64');
        const processing = { key, value };
        await assert.rejects(authority.commit(request, { writer }), { code: 'INVALID_STREAM_RECOVERY_TRANSITION' });
        await assert.rejects(authority.commit(request, { writer, processing }), { code: 'CONFLICT' });
        await etcd.call('/v3/kv/txn', { compare: [], failure: [],
            success: [{ request_put: { key: Buffer.from(key).toString('base64'), value } }] });
        await assert.rejects(authority.commit({ ...request, checkpoint: { ...upgraded, watermark: 2500 } }, { writer, processing }),
            { code: 'INVALID_STREAM_RECOVERY_TRANSITION' });
        await assert.rejects(authority.commit({ ...request, segments: [stop] }, { writer, processing }),
            { code: 'INVALID_STREAM_RECOVERY_TRANSITION' });
        assert.deepEqual(await authority.commit(request, { writer, processing }), { position: 2, segmentIds: [], annotationIds: [] });
        assert.deepEqual(await authority.readTarget(targetId), { revision: 2, checkpoint: upgraded });
        const segment = await authority.readSegment(targetId, segmentId);
        assert.equal(segment.end, null);
        assert.equal(segment.revision, 1);
        assert.deepEqual((await authority.readChange(targetId, 2)).segments, []);
    });

    it('rejects a former leader if its lease is revoked during a commit', async () => {
        const { etcd, authority, writer } = await setup();
        etcd.atCommit(() => { etcd.revoke(writer.lease); });
        await assert.rejects(authority.commit(change('add', 0, [stop]), { writer }), { code: 'CONFLICT' });
        assert.equal((await authority.readTarget(targetId)).revision, 0);
        assert.equal(await authority.readChange(targetId, 1), null);
    });

    it('renews the current leader without allowing an old lease to commit or release the new lease', async () => {
        const { store, authority, writer } = await setup();
        assert.equal(await store.claimTarget(targetId), null);
        const renewed = await store.renewTarget(targetId, writer);
        assert.equal(renewed.session, writer.session);
        assert.notEqual(renewed.lease, writer.lease);
        await store.release(writer);
        await assert.rejects(authority.commit(change('add', 0, [stop]), { writer }), { code: 'CONFLICT' });
        assert.equal((await authority.commit(change('add', 0, [stop]), { writer: renewed })).position, 1);
        assert.equal(await store.renewTarget(targetId, writer), null);
    });

    it('rejects a stale window even if the competing change uses a different segment', async () => {
        const { authority, writer } = await setup();
        await authority.commit(change('new', 0, [stop]), { writer });
        await assert.rejects(authority.commit(change('stale', 0, [{ ...stop, start: 3000, end: 4000 }]), { writer }), { code: 'STALE_TARGET' });
        assert.equal((await authority.readTarget(targetId)).revision, 1);
    });

    it('rejects a cycle built on a phase-target revision that changed before commit', async () => {
        const { store, authority, writer } = await setup();
        const cycleTarget = 'kiln/cycle';
        const cycleWriter = await store.claimTarget(cycleTarget);
        await authority.commit(change('phase', 0, [stop]), { writer });
        const proposal = { targetId: cycleTarget, commandId: 'cycle', expectedRevision: 0,
            sourceRevisions: [{ targetId, expectedRevision: 1 }], segments: [{ ...stop, state: 'cycle' }] };
        await authority.commit(change('progress', 1, [], { checkpoint: { input: 22 } }), { writer });
        await assert.rejects(authority.commit(proposal, { writer: cycleWriter }), { code: 'STALE_DEPENDENCY' });
        assert.equal((await authority.readTarget(cycleTarget)).revision, 0);
        const valid = { ...proposal, sourceRevisions: [{ targetId, expectedRevision: 2 }] };
        assert.equal((await authority.commit(valid, { writer: cycleWriter })).position, 1);
    });

    it('retains a dedicated lead for markup, checked atomically with the target writer', async () => {
        const { etcd, store, authority, writer } = await setup();
        const { segmentIds: [segmentId] } = await authority.commit(change('new', 0, [stop]), { writer });
        const markup = await store.claimMarkup();
        const note = change('reason', 1, [], { markup: [{ segmentId, expectedSegmentRevision: 1, start: 1250, end: 1500, value: 'maintenance' }] });
        await assert.rejects(authority.commit(note, { writer }), { code: 'MARKUP_LEADER_REQUIRED' });
        etcd.atCommit(() => { etcd.revoke(markup.lease); });
        await assert.rejects(authority.commit(note, { writer, markup }), { code: 'CONFLICT' });
        const replacement = await store.claimMarkup();
        const accepted = await authority.commit(note, { writer, markup: replacement });
        assert.equal(accepted.annotationIds.length, 1);
        assert.equal((await authority.readChange(targetId, 2)).markup[0].segmentId, segmentId);
    });

    it('atomically retires a source and creates two new descendants', async () => {
        const { authority, writer } = await setup();
        const { segmentIds: [source] } = await authority.commit(change('new', 0, [stop]), { writer });
        const first = { ...stop, end: 1500, predecessorIds: [source] };
        const second = { ...stop, start: 1500, predecessorIds: [source] };
        const result = await authority.commit(change('split', 1, [first, second], { retire: [{ segmentId: source, expectedRevision: 1 }] }), { writer });
        assert.equal(new Set([...result.segmentIds, source]).size, 3);
        assert.equal((await authority.readSegment(targetId, source)).retired, true);
        const event = await authority.readChange(targetId, 2);
        assert.deepEqual(event.segments.find(row => { return row.segmentId === result.segmentIds[0]; }).predecessorIds, [source]);
        assert.equal(event.segments.length, 3);
    });

    it('requires a replacement ID when a correction changes a phase state', async () => {
        const { authority, writer } = await setup();
        const { segmentIds: [source] } = await authority.commit(change('new', 0, [stop]), { writer });
        const on = { ...stop, state: 'on' };
        await assert.rejects(authority.commit(change('wrong', 1, [{ ...on, segmentId: source, expectedRevision: 1 }]),
            { writer }), { code: 'SEGMENT_STATE_REPLACED' });
        const valid = change('replace', 1, [{ ...on, predecessorIds: [source] }], { retire: [{ segmentId: source, expectedRevision: 1 }] });
        const result = await authority.commit(valid, { writer });
        assert.notEqual(result.segmentIds[0], source);
        assert.equal((await authority.readSegment(targetId, source)).retired, true);
    });

    it('rejects reuse of a command ID with conflicting content', async () => {
        const { authority, writer } = await setup();
        await authority.commit(change('duplicate', 0, [stop]), { writer });
        await assert.rejects(authority.commit(change('duplicate', 0, [{ ...stop, state: 'on' }]), { writer }), { code: 'COMMAND_ID_REUSED' });
    });
});
