import assert from 'node:assert/strict';
import segmentAuthority from '../../../src/application/segmentState/segmentAuthority.js';
import projectSegmentMarkup from '../../../src/application/segmentState/projectSegmentMarkup.js';
import etcdSegmentStore from '../../../src/infrastructure/persistence/etcd/segmentStore.js';
import memoryEtcd from '../../helpers/memoryEtcd.js';

async function fixture() {
    const db = memoryEtcd();
    const store = etcdSegmentStore(db.call);
    const authority = segmentAuthority(store);
    const targetId = 'IChT-2';
    const tokens = { writer: await store.claimTarget(targetId), markup: await store.claimMarkup() };
    const { segmentIds: [segmentId] } = await authority.commit({
        targetId, commandId: 'phase', expectedRevision: 0, segments: [{ start: 0, end: 100, state: 'melting' }]
    }, tokens);
    function edit(commandId, expectedRevision, ...patches) {
        return authority.commit({
            targetId, commandId, expectedRevision,
            markup: patches.map(patch => {
                return { segmentId, expectedSegmentRevision: 1, start: 0, end: 20, value: 'operator note', ...patch };
            })
        }, tokens);
    }
    return { authority, db, edit, segmentId, targetId, tokens };
}

describe('Independent operator markup', () => {
    it('commutes overlapping separate fields and adjacent same-field intervals from one revision', async () => {
        const { edit } = await fixture();
        const results = await Promise.all([
            edit('reason', 1, { field: 'reason' }),
            edit('note', 1, { field: 'note' }),
            edit('reason next', 1, { field: 'reason', start: 20, end: 40 })
        ]);
        assert.deepEqual(results.map(result => { return result.position; }).sort(), [2, 3, 4]);
        assert.deepEqual(await edit('reason', 1, { field: 'reason' }), results[0]);
    });

    it('refuses stale and fresh overlapping edits of the same field', async () => {
        const { edit } = await fixture();
        await edit('reason', 1, { field: 'reason' });
        await assert.rejects(edit('stale', 1, { field: 'reason', start: 10, end: 30 }), { code: 'MARKUP_CONFLICT' });
        await assert.rejects(edit('fresh', 2, { field: 'reason', start: 10, end: 30 }), { code: 'MARKUP_CONFLICT' });
        await assert.rejects(
            edit('batch', 2, { field: 'reason', start: 25, end: 40 }, { field: 'reason', start: 30, end: 50 }),
            { code: 'MARKUP_CONFLICT' }
        );
    });

    it('checks the annotation revision and identity on update or deletion, and retains tombstones in history', async () => {
        const { edit } = await fixture();
        const { annotationIds: [annotationId] } = await edit('reason', 1, { field: 'reason' });
        const change = { annotationId, field: 'reason', expectedRevision: 1 };
        await assert.rejects(edit('move', 2, { ...change, end: 30 }), { code: 'ANNOTATION_INTERVAL_CHANGED' });
        await assert.rejects(edit('relabel field', 2, { ...change, field: 'note' }), { code: 'ANNOTATION_FIELD_CHANGED' });
        await edit('update', 2, { ...change, value: 'checked' });
        await assert.rejects(edit('stale entity', 3, { ...change, value: null }), { code: 'STALE_ENTITY' });
        await edit('remove', 3, { ...change, expectedRevision: 2, value: null });
        await assert.rejects(edit('delayed', 3, { field: 'reason' }), { code: 'MARKUP_CONFLICT' });
        await edit('replace', 4, { field: 'reason' });
    });

    it('refuses direct legacy deletion or replacement of an established field', async () => {
        const { edit } = await fixture();
        const { annotationIds: [annotationId] } = await edit('reason', 1, { field: 'reason' });
        await assert.rejects(edit('unscoped replacement', 2, { annotationId, expectedRevision: 1, value: 'changed' }),
            { code: 'ANNOTATION_FIELD_CHANGED' });
        await assert.rejects(edit('unscoped deletion', 2, { annotationId, expectedRevision: 1, value: null }),
            { code: 'ANNOTATION_FIELD_CHANGED' });
        await edit('scoped deletion', 2, { annotationId, expectedRevision: 1, field: 'reason', value: null });
    });

    it('keeps legacy full retag CAS and separates its projection from independent fields', async () => {
        const { authority, edit, segmentId, targetId } = await fixture();
        await edit('legacy', 1, { value: 'charged' });
        await assert.rejects(edit('stale explicit', 1, { field: 'reason' }), { code: 'MARKUP_CONFLICT' });
        await edit('reason', 2, { field: 'reason', end: 30 });
        await assert.rejects(edit('stale legacy', 2, { value: 'tap' }), { code: 'STALE_TARGET' });
        const legacy = await authority.readChange(targetId, 2);
        const explicit = await authority.readChange(targetId, 3);
        const segment = await authority.readSegment(targetId, segmentId);
        assert.deepEqual(projectSegmentMarkup(segment, new Map(), [...legacy.markup, ...explicit.markup]), [
            { start: 0, end: 20, annotationIds: [legacy.markup[0].annotationId], value: 'charged' },
            { start: 0, end: 30, annotationIds: [explicit.markup[0].annotationId], field: 'reason', value: 'operator note' }
        ]);
    });

    it('refuses a correction calculated against an obsolete segment geometry revision', async () => {
        const { authority, edit, segmentId, targetId, tokens } = await fixture();
        await authority.commit({
            targetId, commandId: 'correct', expectedRevision: 1,
            segments: [{ segmentId, expectedRevision: 1, start: 0, end: 100, state: 'melting' }]
        }, tokens);
        await assert.rejects(edit('old geometry', 1, { field: 'note' }), { code: 'STALE_ENTITY' });
    });
    it('persists a scoped refusal without changing the journal and replays it after a restart', async () => {
        const { authority, db, edit, segmentId, targetId, tokens } = await fixture();
        await edit('saved reason', 1, { field: 'reason' });
        await assert.rejects(edit('refused', 1, { field: 'reason' }), { code: 'MARKUP_CONFLICT' });
        assert.deepEqual(await authority.readTarget(targetId), { revision: 2, checkpoint: null });
        const restarted = segmentAuthority(etcdSegmentStore(db.call));
        const record = await restarted.readMarkupRefusal(targetId, 'refused');
        assert.equal(record.code, 'MARKUP_CONFLICT');
        assert.equal(record.targetRevision, 2);
        assert.deepEqual(record.request.markup, [{
            segmentId, expectedSegmentRevision: 1, start: 0, end: 20, value: 'operator note', field: 'reason'
        }]);
        assert.equal(await restarted.readReceipt(targetId, 'refused'), null);
        await assert.rejects(restarted.commit(record.request, tokens), { code: 'MARKUP_CONFLICT' });
        await assert.rejects(restarted.commit({ ...record.request, expectedRevision: 2 }, tokens), { code: 'COMMAND_ID_REUSED' });
    });

    it('requires a current markup leader to make a durable refusal', async () => {
        const { authority, db, edit, targetId, tokens } = await fixture();
        await edit('saved reason', 1, { field: 'reason' });
        db.revoke(tokens.markup.lease);
        await assert.rejects(edit('expired leader', 1, { field: 'reason' }), { code: 'CONFLICT' });
        assert.equal(await authority.readMarkupRefusal(targetId, 'expired leader'), null);
    });

});
