import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { jsonDigest } from '../replication/canonicalJSON.js';

const name = z.string().min(1).max(1024);
const part = name.regex(/^[A-Za-z0-9_.:-]+$/u);
const messageId = z.string().min(1).max(255);
const positive = z.int().positive();
const value = z.strictObject({
    machine:name,kind:name,occurred_at:z.iso.datetime({offset:true}),
    payload:z.record(z.string(),z.json())
});
const change = z.discriminatedUnion('op', [
    z.strictObject({op:z.literal('upsert'),key:name,value}),
    z.strictObject({op:z.literal('delete'),key:name,machine:name})
]);
const packetSchema = z.strictObject({
    domain:part,sourceId:part,incarnation:part,revision:positive,commandId:name,
    eventId:messageId,changes:z.array(change).min(1)
});
const receiptSchema = z.strictObject({eventId:messageId,digest:z.string().regex(/^[0-9a-f]{64}$/u),revision:positive});

export function operationPacket(input) {
    const packet = packetSchema.parse(input);
    if (!isDeepStrictEqual(input,packet)) { throw new Error('LOSSY_OPERATION_PACKET'); }
    const {sourceId,incarnation,revision,eventId} = packet;
    if (eventId !== `${sourceId}/${incarnation}/${revision}`) { throw new Error('INVALID_OPERATION_ID'); }
    return packet;
}

function receiptOf(packet) {
    return {eventId:packet.eventId,revision:packet.revision,digest:jsonDigest(packet)};
}

export function operationReceipt(input) { return receiptOf(operationPacket(input)); }

function sameReceipt(expected,reply) {
    const actual = receiptSchema.parse(reply);
    if (actual.eventId!==expected.eventId || actual.revision!==expected.revision || actual.digest!==expected.digest) {
        throw new Error('OPERATION_CONFLICT');
    }
    return expected;
}

// A broker confirm is insufficient. The caller must await a committed Central receipt.
export async function relayOperation({next,publish,confirm}) {
    const input = await next();
    if (input===null) { return null; }
    const packet = operationPacket(input);
    const expected = receiptOf(packet);
    sameReceipt(expected,await publish(packet));
    await confirm(expected);
    return expected;
}

function checkScope(packet,scope) {
    if (packet.domain!==scope.domain || packet.sourceId!==scope.sourceId || packet.incarnation!==scope.incarnation) {
        throw new Error('OPERATION_SCOPE');
    }
}

// Scope comes from the authenticated transport. lock must hold the source until commit.
// A baseline is provisioned independently, never inferred from the first delivery.
export function operationAcceptance({transaction}) {
    return async function accept(input,scope) {
        const packet = operationPacket(input);
        checkScope(packet,scope);
        const expected = receiptOf(packet);
        return await transaction(async tx=>{
            const head = await tx.lock(packet.sourceId);
            if (!head) { throw new Error('OPERATION_BASELINE'); }
            checkScope(packet,head);
            if (!positive.safeParse(head.epoch).success || head.epoch!==scope.epoch) { throw new Error('OPERATION_FENCED'); }
            if (packet.revision<=head.revision) {
                const previous = await tx.receipt(packet.eventId);
                if (!previous) { throw new Error('OPERATION_BASELINE'); }
                return sameReceipt(expected,previous);
            }
            if (packet.revision!==head.revision+1) { throw new Error('OPERATION_GAP'); }
            await tx.apply(packet,expected);
            return expected;
        });
    };
}
