import assert from 'node:assert/strict';
import memoryEtcd from '../../helpers/memoryEtcd.js';
import { etcdSegmentStore, segmentAuthority } from '../../../src/application/segmentState/index.js';

let canonicalTimelineWrite;
const targetId = 'oven/phase';
const audit = { id: 42, displayName: 'Supervisor', decidedAt: new Date(1500) };

async function fixture(markupFixture) {
    const store = etcdSegmentStore(memoryEtcd().call);
    const authority = segmentAuthority(store);
    const writer = await store.claimTarget(targetId);
    const markup = await store.claimMarkup();
    const created = await authority.commit({ targetId, commandId: 'initial', expectedRevision: 0,
        segments: [{ start: 1000, end: 2000, state: 'off' }] }, { writer });
    const [segmentId] = created.segmentIds;
    let annotations = [];
    if (markupFixture) {
        await authority.commit({ targetId, commandId: 'existing-edits', expectedRevision: 1,
            markup: markupFixture.map(change => {
                return { segmentId, expectedSegmentRevision: 1, start: 1000, end: 2000, ...change };
            }) }, { writer, markup });
        ({ markup: annotations } = await authority.readChange(targetId, 2));
    }
    const targetRevision = markupFixture ? 2 : 1;
    const archive = { async timelineSnapshot() {
        return { position: targetRevision, segments: [await authority.readSegment(targetId, segmentId)], markup: annotations };
    } };
    const edits = canonicalTimelineWrite({ targetId, archive, authority, store,
        commit(command) { return authority.commit(command, { writer, markup }); } });
    const patch = { segmentId, expectedRevision: 1, targetRevision, commandId: 'edit', tags: ['repair'], properties: { note: 'r' } };
    return { edits, authority, patch };
}

describe('canonical timeline markup writes', () => {
    before(async () => {
        ({ default: canonicalTimelineWrite } = await import('../../../src/application/segmentState/canonicalTimelineWrite.js'));
    });

    it('records stable interval markup and deduplicates an authenticated retry with another request time', async () => {
        const { edits, authority, patch } = await fixture();
        const reply = await edits.update(patch, audit);
        assert.deepEqual(await edits.replay(patch, { ...audit, decidedAt: new Date(1600) }), reply);
        const { markup: [annotation] } = await authority.readChange(targetId, 2);
        assert.deepEqual(annotation.data, { tags: ['repair'], properties: { note: 'r' },
            audit: { id: 42, displayName: 'Supervisor', decidedAt: '1970-01-01T00:00:01.500Z' } });
        await assert.rejects(edits.replay({ ...patch, tags: ['other'] }, audit), { code: 'COMMAND_ID_REUSED' });
    });

    it('fences a second edit from the same rendered target revision', async () => {
        const { edits, patch } = await fixture();
        await edits.update(patch, audit);
        await assert.rejects(edits.update({ ...patch, commandId: 'second' }, audit), { code: 'STALE_TARGET' });
    });

    it('keeps authenticated field edits independent without trusting audit data from the client', async () => {
        const { edits, authority, patch } = await fixture();
        const { tags, properties, ...base } = patch;
        assert.deepEqual([tags, properties], [['repair'], { note: 'r' }]);
        function edit(field, commandId) {
            return { ...base, commandId, annotationEdits: [{ field, start: 1000, end: 2000, value: field,
                data: { audit: { id: 99 } } }] };
        }
        await edits.update(edit('a', 'field-a'), audit);
        const result = await edits.update(edit('b', 'field-b'), audit);
        assert.equal(result.position, 3);
        assert.equal((await authority.readChange(targetId, 3)).markup[0].data.audit.id, 42);
        const conflict = edit('a', 'conflict');
        await assert.rejects(edits.update(conflict, audit), { code: 'MARKUP_CONFLICT' });
        await assert.rejects(edits.replay(conflict, audit), { code: 'MARKUP_CONFLICT' });
    });
    it('replaces legacy tags while keeping independent fields intact', async () => {
        const { edits, authority, patch } = await fixture([{ value: 'old tag' }, { field: 'note', value: 'keep this' }]);
        await edits.update(patch, audit);
        const { markup } = await authority.readChange(targetId, 3);
        assert.deepEqual(markup.map(row => { return [row.field, row.value]; }), [[undefined, null], [undefined, 'repair']]);
    });

});
