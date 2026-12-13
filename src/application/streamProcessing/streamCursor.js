import { processingError } from './processingError.js';
import { validId } from './checkpointIdentity.js';

const maxOffset = 2n ** 64n - 1n;

export function parseStreamOffset(value) {
    if (typeof value !== 'string' || !/^(?:0|[1-9][0-9]{0,19})$/u.test(value) || BigInt(value) > maxOffset) {
        throw processingError('INVALID_STREAM_OFFSET', 'A stream offset must be an unsigned 64-bit decimal string');
    }
    return BigInt(value);
}

/** Recover the stream delivery immediately before a saved next seek position. */
export function streamResumeAnchor({ incarnation, nextOffset, lastAppliedEventId }) {
    const next = parseStreamOffset(nextOffset);
    if (next === 0n) { return undefined; }
    if (!validId(incarnation) || !validId(lastAppliedEventId)) {
        throw processingError('STREAM_ANCHOR_REQUIRED', 'The saved stream position has no stable replay anchor');
    }
    return { incarnation, offset: String(next - 1n), eventId: lastAppliedEventId };
}

/** Check broker bounds before attaching: the broker may clamp an unavailable position. */
export function resumeStreamOffset(position, broker) {
    if (!validId(position?.sourceId) || !validId(position?.incarnation) ||
        position.sourceId !== broker?.sourceId || position.incarnation !== broker?.incarnation) {
        throw processingError('STREAM_IDENTITY_CHANGED', 'The saved position belongs to a different stream incarnation');
    }
    const saved = parseStreamOffset(position.nextOffset);
    const first = parseStreamOffset(broker.firstOffset);
    const next = parseStreamOffset(broker.nextOffset);
    if (first > next || saved > next) {
        throw processingError('STREAM_POSITION_OUT_OF_RANGE', 'The saved position exceeds the verified stream range');
    }
    if (saved < first) {
        throw processingError('STREAM_HISTORY_EXPIRED', 'Stream retention removed part of the unprocessed range');
    }
    return position.nextOffset;
}

/**
 * Advance across the durable prefix of one ordered, unfiltered subscription.
 * Offsets can be sparse; a later durable result cannot pass an earlier pending delivery.
 */
export function advanceStreamPosition(position, deliveries) {
    let next = parseStreamOffset(position.nextOffset);
    let previous = next - 1n;
    let pending = false;
    for (const delivery of deliveries) {
        const current = parseStreamOffset(delivery.offset);
        if (current <= previous) {
            throw processingError('STREAM_ORDER_VIOLATION', 'Deliveries must be in stream order from the saved position');
        }
        previous = current;
        pending ||= delivery.durable !== true;
        if (!pending) {
            if (current === maxOffset) {
                throw processingError('STREAM_POSITION_OUT_OF_RANGE', 'The next stream position cannot be represented');
            }
            next = current + 1n;
        }
    }
    return { ...position, nextOffset: next.toString() };
}
