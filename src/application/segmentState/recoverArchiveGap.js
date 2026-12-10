import { commandError } from './segmentCommand.js';

function checkPosition(position, minimum) {
    if (!Number.isSafeInteger(position) || position < minimum) {
        throw commandError('ARCHIVE_CURSOR_INVALID', 'The archive did not report its expected contiguous position');
    }
    return position;
}

async function recoverPosition({ archive, readChange }, targetId, position, signal) {
    signal?.throwIfAborted();
    const event = await readChange(targetId, position, { signal });
    signal?.throwIfAborted();
    if (event === null || event === undefined) {
        return { position: checkPosition(await archive.position(targetId), position - 1) };
    }
    if (event.targetId !== targetId || event.position !== position) {
        throw commandError('JOURNAL_SEQUENCE_MISMATCH', 'The retained journal returned a different target or position');
    }
    const applied = await archive.receive(event);
    const cursor = checkPosition(applied?.position, applied?.blocked ? position - 1 : position);
    if (applied.blocked && applied.blocked.position !== cursor + 1) {
        throw commandError('ARCHIVE_CURSOR_INVALID', 'The blocked event must immediately follow the archive cursor');
    }
    return { position: cursor, blocked: applied.blocked };
}

async function recoverSnapshot({ archive, snapshot }, missing, targetId, through, signal) {
    if (!snapshot) { return missing; }
    const minimumPosition = missing.missingPosition ?? missing.blocked.position;
    const envelope = await snapshot.load(targetId, { minimumPosition, signal });
    signal?.throwIfAborted();
    if (!envelope) { return missing; }
    const { position } = await archive.installSnapshot(envelope, { ...snapshot.trust, targetId, minimumPosition });
    const verified = checkPosition(position, minimumPosition);
    return { status: verified >= through ? 'caught-up' : 'more', position: verified };
}

/** Replay retained positions independently of broker publishing. An absent event requires snapshot recovery. */
export default function recoverArchiveGap(ports) {
    const { archive } = ports;
    return async function recover(targetId, through, { limit = 32, signal } = {}) {
        if (typeof targetId !== 'string' || !targetId || !Number.isSafeInteger(through) || through < 0 ||
            !Number.isSafeInteger(limit) || limit < 1 || limit > 128) {
            throw new TypeError('Invalid canonical archive recovery range or limit');
        }
        signal?.throwIfAborted();
        let position = checkPosition(await archive.position(targetId), 0);
        for (let count = 0; count < limit && position < through; count += 1) {
            const next = position + 1;
            // Each replay begins at the position the archive has durably applied.
            // eslint-disable-next-line no-await-in-loop
            const result = await recoverPosition(ports, targetId, next, signal);
            ({ position } = result);
            if (result.blocked) {
                return recoverSnapshot(ports, { status: 'projection-blocked', position, blocked: result.blocked }, targetId, through, signal);
            }
            if (position < next) {
                return recoverSnapshot(ports, { status: 'snapshot-required', position, missingPosition: next }, targetId, through, signal);
            }
        }
        return { status: position >= through ? 'caught-up' : 'more', position };
    };
}
