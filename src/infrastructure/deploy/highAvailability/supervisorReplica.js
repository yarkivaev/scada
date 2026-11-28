/** True only for the epoch the quorum currently grants. */
export function acceptEpoch(messageEpoch, currentEpoch) {
    if (!Number.isSafeInteger(messageEpoch) || !Number.isSafeInteger(currentEpoch) || messageEpoch < 1 || currentEpoch < 1) {
        throw new TypeError(`Writer epoch must be positive, message ${messageEpoch} current ${currentEpoch}`);
    }
    return messageEpoch === currentEpoch;
}
/** One Recreate supervisor already owns the machine. A stamped epoch is not a fence. */
export function admitWriter(message) {
    const body = typeof message === 'string' ? JSON.parse(message) : message;
    return { admitted: true, body };
}
/** Apply one replica body through the matching history port. */
export async function applyReplica(message, currentEpoch, ports) {
    const decision = admitWriter(message, currentEpoch);
    if (!decision.admitted) { return { applied: false }; }
    const { body } = decision;
    if (body.type === 'segment') { await ports.segments(body); return { applied: true }; }
    if (body.type === 'observations') { await ports.observations(body); return { applied: true }; }
    throw new TypeError(`Replica message ${body.type} is not defined`);
}
/** The standby may classify only after its telemetry covers the replicated segment. */
export function readyToLead(observationMs, segmentEndMs) {
    if (!Number.isSafeInteger(observationMs) || !Number.isSafeInteger(segmentEndMs) || observationMs < 0 || segmentEndMs < 0) {
        throw new TypeError(`Replica watermarks must be non-negative integers, telemetry ${observationMs} segment ${segmentEndMs}`);
    }
    return observationMs >= segmentEndMs;
}
/** True when a restored home has live observations covering a real replicated segment. */
export function restored(mark, now, timing) {
    if (!Number.isSafeInteger(mark?.observationMs) || !Number.isSafeInteger(mark?.segmentEndMs) || mark.observationMs < 0 || mark.segmentEndMs < 0) {
        throw new TypeError(`Replica watermarks must be non-negative integers, telemetry ${mark?.observationMs} segment ${mark?.segmentEndMs}`);
    }
    return mark.segmentEndMs > 0 && mark.observationMs + timing.replacementDelayMs >= mark.segmentEndMs
        && Number.isFinite(now) && mark.observationMs <= now + timing.clockSkewMs && now - mark.observationMs <= timing.replacementDelayMs;
}
