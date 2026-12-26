import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { jsonDigest } from '../../../src/infrastructure/replication/canonicalJSON.js';
import { phaseDecision, signedPhaseRelay, verifiedPhase } from '../../../src/application/segmentState/index.js';

const signer = { id: 'holder', ...generateKeyPairSync('ed25519') };
const channel = { stream: 'test.changes', exchange: 'test.events' };
const scope = { holderId: signer.id, targetId: 'station/phase', epoch: 4, generation: 'g2', baseline: 1 };
const change = { targetId: scope.targetId, position: 2, commandId: 'sample', markup: [{ data: { audit: {} } }] };

function fixture() {
    const state = { position: 1, active: true, sent: [] };
    const replica = {
        readTarget() { return { timeIndex: 1, revision: 2 }; },
        readChange() { return change; },
        readReceipt() { return { result: { position: 2 } }; }
    };
    const cursor = {
        load() { return state.position; },
        advance(grant, before, next) {
            assert.deepEqual(grant, scope);
            assert.equal(before, state.position);
            state.position = next;
            return true;
        }
    };
    const options = { signer, channel, scope, cursor, replica, lease() { return state.active; },
        sink: { write([message]) { state.sent.push(message); } },
        receipt(eventId) { return { eventId, position: 2, digest: jsonDigest(change) }; } };
    return { state, options };
}

describe('Signed phase delivery', () => {
    it('replays a stable packet after a lost reply and checks the lease again before advancing', async () => {
        const { state, options } = fixture();
        await assert.rejects(signedPhaseRelay({ ...options, receipt() { return null; } })(), /PHASE_RECEIPT/u);
        await assert.rejects(signedPhaseRelay({ ...options, receipt(id) {
            state.active = false;
            return options.receipt(id);
        } })(), /PHASE_FENCED/u);
        assert.equal(state.position, 1);
        state.active = true;
        assert.equal(await signedPhaseRelay(options)(), 2);
        const [first, second, third] = state.sent;
        assert.deepEqual(second, first);
        assert.deepEqual(third, first);
        assert.equal(first.exchange, channel.exchange);
        assert.equal(first.options.messageId, 'g2/station/phase/2');
        const key = { publicKey: signer.publicKey, role: 'phases', scope, targets: [scope.targetId] };
        const trusted = new Map([[signer.id, key]]);
        const record = { eventId: first.options.messageId, body: first.body };
        assert.deepEqual(verifiedPhase(channel.stream, trusted, record), { scope, event: change });
        assert.throws(() => { verifiedPhase('other', trusted, record); });
        key.scope = { ...scope, generation: 'other' };
        assert.throws(() => { verifiedPhase(channel.stream, trusted, record); }, /PHASE_FENCED/u);
    });
    it('rejects invalid targets, stale cursors and decisions without a matching receipt', async () => {
        const { state, options } = fixture();
        assert.throws(() => { signedPhaseRelay({ ...options, scope: { ...scope, targetId: '' } }); });
        state.position = 3;
        await assert.rejects(signedPhaseRelay(options)(), /PHASE_CURSOR/u);
        assert.deepEqual(state.sent, []);
        assert.deepEqual((await phaseDecision(options.replica, scope, 2)).annotations, change.markup);
        options.replica.readReceipt = () => { return { refusal: 'declined' }; };
        await assert.rejects(phaseDecision(options.replica, scope, 2), /PHASE_DECISION_RECEIPT/u);
    });
});
