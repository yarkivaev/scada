import { admitWriter } from './supervisorReplica.js';

/** The epoch the quorum granted this receiver. Never a second hardcoded leader. */
export function grantedEpoch(value) {
    const epoch = Number(value);
    if (!Number.isSafeInteger(epoch) || epoch < 1) {
        throw new TypeError(`Writer epoch must be positive, message ${value}`);
    }
    return epoch;
}

/** Publish only when admitWriter accepts the body. */
export default function segmentAdmit(currentEpoch, publish) {
    if (typeof publish !== 'function') { throw new TypeError('Segment publish port required'); }
    const epoch = grantedEpoch(currentEpoch);
    return async function accept(message) {
        const decision = admitWriter(message, epoch);
        if (decision.admitted) {
            await publish(decision.body);
            return { applied: true };
        }
        return { applied: false };
    };
}
