import { isDeepStrictEqual } from 'node:util';
import { jsonDigest } from '../../infrastructure/replication/canonicalJSON.js';
import { signedEntry, verifiedEntry } from '../../infrastructure/messaging/rabbitmq/orderedStream.js';
import relaySegmentJournal from './relaySegmentJournal.js';

export function validatePhaseGrant({ targetId, epoch, generation, holderId, baseline }, key) {
    if (typeof targetId !== 'string' || !targetId ||
        typeof generation !== 'string' || !/^[A-Za-z0-9_.:-]{1,160}$/u.test(generation) ||
        !Number.isSafeInteger(epoch) || epoch < 1 || typeof holderId !== 'string' || !holderId || key !== holderId ||
        !Number.isSafeInteger(baseline) || baseline < 1) { throw new Error('PHASE_SCOPE'); }
}

function identity({ generation, targetId, baseline }, event) {
    if (event.targetId !== targetId || !Number.isSafeInteger(event.position) || event.position <= baseline) {
        throw new Error('PHASE_POSITION');
    }
    return `${generation}/${targetId}/${event.position}`;
}

/** Authenticate the full change against the configured stream and assignment. */
export function verifiedPhase(stream, trusted, record) {
    const envelope = JSON.parse(record.body.toString());
    const { entry, role } = verifiedEntry(stream, trusted, envelope);
    const { scope } = trusted.get(envelope.key);
    validatePhaseGrant(scope, envelope.key);
    const { event } = entry;
    if (role !== 'phases' || entry.targetId !== scope.targetId || entry.epoch !== scope.epoch ||
        entry.id !== record.eventId || identity(scope, event) !== record.eventId) { throw new Error('PHASE_FENCED'); }
    return { scope, event };
}

export async function requirePhaseLease(lease, scope) {
    if (await lease(scope) !== true) { throw new Error('PHASE_FENCED'); }
}

function publication({ scope, signer, sink, lease, receipt, channel }) {
    const { stream, exchange } = channel;
    if (!stream || !exchange) { throw new Error('PHASE_SCOPE'); }
    return async event => {
        const id = identity(scope, event);
        const expected = { eventId: id, position: event.position, digest: jsonDigest(event) };
        const envelope = signedEntry(stream, signer, { id, targetId: scope.targetId, epoch: scope.epoch, event });
        await requirePhaseLease(lease, scope);
        await sink.write([{ exchange, routingKey: scope.targetId,
            body: Buffer.from(JSON.stringify(envelope)),
            options: { contentType: 'application/json', messageId: id, mandatory: true, persistent: true } }]);
        if (!isDeepStrictEqual(await receipt(id), expected)) { throw new Error('PHASE_RECEIPT'); }
    };
}

/** Only a matching committed projection receipt advances the cursor. The cursor
 * must atomically compare the grant and prior position when advancing it. */
export function signedPhaseRelay({ replica, scope: grant, cursor, ...delivery }) {
    const scope = Object.freeze({ ...grant });
    validatePhaseGrant(scope, delivery.signer.id);
    const relay = relaySegmentJournal({
        async readTarget(id) {
            const head = await replica.readTarget(id);
            if (head.timeIndex !== 1 || !Number.isSafeInteger(head.revision) || head.revision < scope.baseline) {
                throw new Error('PHASE_HEAD');
            }
            return head;
        },
        async publishedPosition() {
            const position = await cursor.load(scope);
            const head = await replica.readTarget(scope.targetId);
            if (!Number.isSafeInteger(position) || position < scope.baseline || position > head.revision) {
                throw new Error('PHASE_CURSOR');
            }
            return position;
        },
        readChange(id, position) { return replica.readChange(id, position); },
        publish: publication({ ...delivery, scope }),
        async advancePublished(id, position) {
            await requirePhaseLease(delivery.lease, scope);
            return cursor.advance(scope, position - 1, position);
        }
    });
    return limit => { return relay(scope.targetId, limit); };
}

/** Read audit annotations only after matching the committed command receipt. */
export async function phaseDecision(replica, scope, position) {
    validatePhaseGrant(scope, scope.holderId);
    const { targetId, generation } = scope;
    const event = await replica.readChange(targetId, position);
    if (!event || event.position !== position || !event.commandId) { throw new Error('PHASE_POSITION'); }
    identity(scope, event);
    const annotations = event.markup.filter(mark => { return mark.data?.audit !== undefined; });
    if (!annotations.length) { return null; }
    const { commandId } = event;
    const receipt = await replica.readReceipt(targetId, commandId);
    if (receipt?.result?.position !== position || receipt.refusal) { throw new Error('PHASE_DECISION_RECEIPT'); }
    return { targetId, generation, position, commandId, digest: jsonDigest(event), annotations };
}
