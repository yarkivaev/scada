import assert from 'node:assert/strict';
import { orderedWrite, streamRemapDigest } from '@yarkivaev/scada/segment-state';

const owner = { worker: 'a', epoch: 3, lease: '123', revision: '99' };
const previous = { sourceId: 'input', incarnation: 'old', replayOffset: '30', replayEventId: 'first', nextOffset: '35', lastAppliedEventId: 'last' };
const candidate = { ...previous, incarnation: 'new', replayOffset: '0', nextOffset: '3' };
const empty = { sourceId: 'empty', incarnation: 'empty-v1', replayOffset: '0', nextOffset: '0' };
const checkpoint = { kind: 'rabbitmq-stream-recovery-v1', generation: 5, rulesVersion: 'v1', watermark: 300,
    warmupStart: 100, seed: { position: 10, parameters: {} }, sources: [previous, empty] };
const certificate = { targetId: 'oven/phase', checkpoint, revision: 11, epoch: 3, sources: [
    { previous, candidate, count: 3, digest: 'a'.repeat(64) },
    { previous: empty, candidate: { ...empty, incarnation: 'empty-v2' }, count: 0, digest: 'b'.repeat(64) }
] };

function fixture(head = { revision: 11, checkpoint }, result = 'ACCEPTED', role = 'worker') {
    const proposals = [];
    const replica = {
        readReceipt(target, id) { return proposals.find(row => { return row.change.command.commandId === id; })?.change.receipt; },
        readTarget() { return head; }
    };
    const session = {
        async barrier() {},
        async submit(signer, message) {
            assert.equal(signer, 'worker-key');
            proposals.push(message);
            return { result };
        }
    };
    return { write: orderedWrite({ replica, session, role, signer: 'worker-key' }), proposals };
}

describe('ordered journal stream replacement', () => {
    const approvedDigest = streamRemapDigest(certificate);
    it('binds approval to the worker epoch, exact checkpoint and sparse stream overlap', async () => {
        const { write, proposals } = fixture();
        const result = await write.remapStreams(certificate, { owner, approvedDigest });
        assert.deepEqual(result, { position: 12, segmentIds: [], annotationIds: [] });
        assert.deepEqual(await write.remapStreams(certificate, { owner, approvedDigest }), result);
        assert.equal(proposals.length, 1);
        const [{ type, owner: fence, change }] = proposals;
        assert.equal(type, 'propose');
        assert.deepEqual(fence, owner);
        assert.deepEqual(change.head, { revision: 12, checkpoint: { ...checkpoint, generation: 6,
            sources: certificate.sources.map(row => { return row.candidate; }) } });
        assert.deepEqual(change.event.segments, []);
        assert.deepEqual(change.event.markup, []);
        assert.equal(change.command.commandId, `stream-remap:${approvedDigest}`);
        await assert.rejects(fixture().write(change.command, { owner }), { code: 'INVALID_STREAM_RECOVERY_TRANSITION' });
    });

    it('checks a terminal anchor even where no warmup needs replay', () => {
        const proof = structuredClone(certificate);
        const row = proof.sources[0];
        for (const endpoint of [row.previous, row.candidate]) {
            endpoint.replayOffset = endpoint.nextOffset;
            delete endpoint.replayEventId;
        }
        row.count = 1;
        assert.match(streamRemapDigest(proof), /^[a-f0-9]{64}$/u);
        row.count = 0;
        assert.throws(() => { streamRemapDigest(proof); });
    });

    it('requires a matching live assignment and independent approval', async () => {
        const { write, proposals } = fixture();
        assert.equal(fixture(undefined, undefined, 'operator').write.remapStreams, undefined);
        await assert.rejects(write.remapStreams(certificate, { owner }), { code: 'UNAPPROVED_STREAM_REMAP' });
        await assert.rejects(write.remapStreams(certificate, { owner: { ...owner, epoch: 4 }, approvedDigest }), { code: 'UNAPPROVED_STREAM_REMAP' });
        const changed = structuredClone(certificate);
        changed.sources[0].digest = 'c'.repeat(64);
        await assert.rejects(write.remapStreams(changed, { owner, approvedDigest }), { code: 'UNAPPROVED_STREAM_REMAP' });
        assert.equal(proposals.length, 0);
        await assert.rejects(fixture(undefined, 'FENCED').write.remapStreams(certificate, { owner, approvedDigest }), { code: 'FENCED' });
        await Promise.all([{ revision: 12, checkpoint }, { revision: 11, checkpoint: { ...checkpoint, watermark: 301 } }].map(async head => {
            const stale = fixture(head);
            await assert.rejects(stale.write.remapStreams(certificate, { owner, approvedDigest }), { code: 'STALE_TARGET' });
        }));
    });

    it('rejects lost endpoints, omitted sources, changed identity and impossible overlap counts', () => {
        for (const invalid of [{ incarnation: 'old' }, { sourceId: 'other' }, { replayEventId: 'other' },
            { lastAppliedEventId: 'other' }, { nextOffset: '2' }]) {
            const bad = structuredClone(certificate);
            Object.assign(bad.sources[0].candidate, invalid);
            assert.throws(() => { streamRemapDigest(bad); });
        }
        const missing = structuredClone(certificate);
        missing.sources.pop();
        assert.throws(() => { streamRemapDigest(missing); });
        const nonempty = structuredClone(certificate);
        nonempty.sources[1].count = 1;
        assert.throws(() => { streamRemapDigest(nonempty); });
    });
});
