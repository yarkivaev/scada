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
        return checkPosition(await archive.position(targetId), position - 1);
    }
    if (event.targetId !== targetId || event.position !== position) {
        throw commandError('JOURNAL_SEQUENCE_MISMATCH', 'The retained journal returned a different target or position');
    }
    const applied = await archive.receive(event);
    return checkPosition(applied?.position, position);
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
            position = await recoverPosition(ports, targetId, next, signal);
            if (position < next) { return { status: 'snapshot-required', position, missingPosition: next }; }
        }
        return { status: position >= through ? 'caught-up' : 'more', position };
    };
}
