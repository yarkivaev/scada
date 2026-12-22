import assert from 'node:assert/strict';
import shopWithTimeline from '../../../src/application/shopWithTimeline.js';

describe('canonical timeline mode', () => {
    it('exposes only canonical reads and commands for an adopted target', async () => {
        const segment = { segmentId: 'catalog-id', revision: 2, start_time: new Date(500), end_time: new Date(2000), duration: 1.5, name: 'off' };
        const commands = [];
        const port = {
            async list() { return [segment]; },
            async pending() { return []; },
            async latest() { return segment; },
            async rowById(id) { return id === segment.segmentId ? segment : null; },
            async update(command) { commands.push(command); return { status: 'updated' }; }
        };
        const timeline = shopWithTimeline('kiln', { canonicalSegmentTimeline: id => { return id === 'kiln' ? port : null; } });
        assert.deepEqual(await timeline.list({}), [segment]);
        assert.deepEqual(await timeline.canonical.rowById('catalog-id'), segment);
        const command = { segmentId: 'catalog-id', commandId: 'reason', expectedRevision: 2 };
        await timeline.canonical.update(command, {});
        await assert.rejects(timeline.retag(new Date(500), ['maintenance']), { code: 'CANONICAL_ID_REQUIRED' });
        await assert.rejects(timeline.respond('old-request', {}), { code: 'CANONICAL_ID_REQUIRED' });
        assert.deepEqual(commands, [command]);
    });
});
