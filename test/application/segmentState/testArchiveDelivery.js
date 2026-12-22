import assert from 'node:assert/strict';

describe('canonical archive delivery', () => {
    let archiveCollector;
    before(async () => {
        ({ archiveCollector } = await import('../../../src/infrastructure/messaging/rabbitmq/segmentArchiveAmqp.js'));
    });

    it('finishes consumption only after the archive durably receives the event', async () => {
        const event = { targetId: 'kiln/phase', position: 2 };
        let saved;
        let settled = false;
        let complete;
        const durable = new Promise(resolve => { complete = resolve; });
        const collector = archiveCollector(['kiln/phase'], {
            async receive(value) {
                saved = value;
                await durable;
                return { position: 0 };
            }
        });
        const accept = collector.accept({ content: Buffer.from(JSON.stringify(event)) }).then(() => { settled = true; });
        assert.equal(settled, false);
        assert.deepEqual(saved, event);
        complete();
        await accept;
        assert.equal(settled, true);
    });

    it('refuses unauthorized targets even if the broker delivered their events to this queue', async () => {
        const collector = archiveCollector(['kiln/phase'], {
            async receive() { assert.fail('unassigned archive stream'); }
        });
        await assert.rejects(collector.accept({ content: Buffer.from(JSON.stringify({ targetId: 'other', position: 1 })) }),
            { code: 'ARCHIVE_TARGET_NOT_ASSIGNED' });
    });

    it('waits for durable quarantine before settling a permanent archive conflict', async () => {
        const refused = [];
        const collector = archiveCollector(['kiln/phase'], {
            async receive() { throw Object.assign(new Error('position already assigned'), { code: 'ARCHIVE_EVENT_CONFLICT' }); }
        }, async record => { refused.push(record); });
        const body = JSON.stringify({ targetId: 'kiln/phase', position: 1 });
        await collector.accept({ content: Buffer.from(body) });
        assert.deepEqual(refused, [{ body, code: 'ARCHIVE_EVENT_CONFLICT' }]);
    });
});
