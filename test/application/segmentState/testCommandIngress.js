import assert from 'node:assert/strict';

describe('canonical command ingress', () => {
    let segmentCommandCollector;
    before(async () => {
        ({ segmentCommandCollector } = await import('../../../src/infrastructure/messaging/stomp/segmentCommandStomp.js'));
    });
    function delivery(command) {
        return { payload: JSON.stringify({ protocol: 'scada.segment-command.v1', command }) };
    }

    it('passes the durable command ID to the one target writer and awaits its commit', async () => {
        const targetId = 'kiln/phase';
        const writer = { session: 'active', lease: '7' };
        const command = { targetId, commandId: 'batch:10', expectedRevision: 0,
            segments: [{ start: 1000, end: null, state: 'off' }] };
        const committed = { position: 1, segmentIds: ['catalog-id'] };
        const authority = { async commit(actual, tokens) {
            assert.deepEqual(actual, command);
            assert.deepEqual(tokens, { writer });
            return committed;
        } };
        const collector = segmentCommandCollector({ targetId, authority, writerFor: async () => { return writer; } });
        assert.deepEqual(await collector.accept(delivery(command)), committed);
    });

    it('rejects scoped producer violations before touching the authoritative store', async () => {
        const authority = { async commit() { assert.fail('unassigned or operator commit'); } };
        const collector = segmentCommandCollector({
            targetId: 'kiln/phase', authority, writerFor: async () => { assert.fail('unexpected leader lookup'); }
        });
        await assert.rejects(collector.accept(delivery({ targetId: 'other' })), { code: 'COMMAND_TARGET_NOT_ASSIGNED' });
        await assert.rejects(collector.accept(delivery({ targetId: 'kiln/phase', markup: [{ value: 'maintenance' }] })),
            { code: 'MARKUP_LEADER_REQUIRED' });
    });

    it('finishes a stale command delivery only after its rejection is durably handed back', async () => {
        const writerFor = async () => { return { session: 'active', lease: '7' }; };
        const authority = { async commit() { throw Object.assign(new Error('stale'), { code: 'STALE_TARGET' }); } };
        const command = { targetId: 'kiln/phase', commandId: 'stale-command' };
        const rejected = [];
        const collector = segmentCommandCollector({ targetId: command.targetId, authority, writerFor,
            async quarantine(record) { rejected.push(record); } });
        const frame = delivery(command);
        await collector.accept(frame);
        assert.deepEqual(rejected, [{ body: frame.payload, code: 'STALE_TARGET' }]);
    });
});
