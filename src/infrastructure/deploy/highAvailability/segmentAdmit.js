import { acceptEpoch, admitWriter } from './supervisorReplica.js';

/** The epoch the quorum granted this receiver. Never a second hardcoded leader. */
export function grantedEpoch(value) {
    const epoch = Number(value);
    if (!Number.isSafeInteger(epoch) || epoch < 1) {
        throw new TypeError(`Writer epoch must be positive, message ${value}`);
    }
    return epoch;
}

/** Publish only when admitWriter accepts the body. */
export default function segmentAdmit(currentEpoch, publish, { enforceEpoch = false } = {}) {
    if (typeof publish !== 'function') { throw new TypeError('Segment publish port required'); }
    const epoch = grantedEpoch(currentEpoch);
    return async function accept(message) {
        const decision = admitWriter(message, epoch);
        if (enforceEpoch && decision.body.epoch !== undefined && !acceptEpoch(decision.body.epoch, epoch)) {
            return { applied: false };
        }
        if (decision.admitted) {
            await publish(decision.body);
            return { applied: true };
        }
        return { applied: false };
    };
}
