const phaseKind = 'phase';
const markupFrames = new Set(['retag', 'split', 'split-family']);

function nonempty(value) {
    return typeof value === 'string' && value.trim().length > 0;
}

function validPhase({ name, start, end, duration, status }) {
    return nonempty(name) && name.length <= 160
        && Number.isSafeInteger(start) && Number.isSafeInteger(end) && Number.isFinite(duration)
        && (duration === 0
            ? end >= start && (status === undefined || status === 'pending')
            : duration > 0 && end > start && (status === undefined || status === 'completed'));
}

function validIdentity(match) {
    return nonempty(match?.segmentId) && match.segmentId.length <= 240
        && Number.isSafeInteger(match.revision) && match.revision > 0;
}

function resolveIdentity(matches, lineage) {
    if (lineage?.create === true && matches.length === 0) {
        return {};
    }
    const candidates = lineage === undefined ? matches : [...matches, lineage];
    const [first] = candidates;
    if (candidates.length === 0) {
        return { reason: 'UNKNOWN_LEGACY_IDENTITY' };
    }
    if (!candidates.every(match => {
        return validIdentity(match) && match.segmentId === first.segmentId && match.revision === first.revision;
    })) {
        return { reason: 'AMBIGUOUS_LEGACY_IDENTITY' };
    }
    return { segmentId: first.segmentId, expectedRevision: first.revision };
}

function frameProblem(body, target) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
        return 'INVALID_LEGACY_PHASE';
    }
    if (body.machine !== target.machine || (body.kind !== undefined && body.kind !== phaseKind)) {
        return 'LEGACY_TARGET_MISMATCH';
    }
    if (markupFrames.has(body.type)) {
        return 'LEGACY_MARKUP_REQUIRES_AUTHORITY';
    }
    if ((body.type !== undefined && body.type !== 'segment') || !validPhase(body)) {
        return 'INVALID_LEGACY_PHASE';
    }
    return undefined;
}

async function translate(input, expectedRevision, { target, aliases, sourceLineage }) {
    const { targetId, commandId, sourcePosition, checkpoint, body } = input;
    const reason = frameProblem(body, target);
    if (reason) { return { reason }; }
    const { name, start, end, duration, machine } = body;
    const reference = { targetId, machine, kind: phaseKind, start, expectedRevision, sourcePosition };
    const [matches, lineage] = await Promise.all([aliases(reference), sourceLineage(reference)]);
    const identity = resolveIdentity(matches, lineage);
    if (identity.reason) { return identity; }
    const segment = { ...identity, start, end: duration === 0 ? null : end, state: name };
    return { command: {
        targetId,
        commandId,
        expectedRevision,
        segments: [segment],
        retire: [],
        ...(checkpoint !== undefined && { checkpoint })
    } };
}

function checkDelivery({ targetId, commandId, sourcePosition }, expectedRevision, target) {
    if (targetId !== target.targetId || !nonempty(commandId) || commandId.length > 240
        || !nonempty(sourcePosition) || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
        throw new TypeError('Legacy phase delivery requires a bound target, durable source position, command ID and target revision');
    }
}

/**
 * Adapts Supervisor 2.0.98 phase frames for one canonical target.
 * Durable ingress supplies the command ID and original source position. The
 * prepare port atomically freezes the first translation or quarantine outcome,
 * returning that outcome on retry and rejecting reuse with different wire input.
 * The revision used for translation may advance between deliveries.
 *
 * Aliases return an array of saved { segmentId, revision } matches, including
 * prior starts after a move. Source lineage returns a match, { create: true }
 * with proof of a new phase, or undefined. Both use the requested target revision.
 * A missing time alias alone cannot establish that the phase is new.
 * Quarantine durably records the original input and is idempotent per command.
 * Operator changes go through the markup leader separately from phase frames.
 */
export default function legacyIdentity(ports) {
    const { target, prepare, authority, quarantine } = ports;
    return {
        async accept(delivery, { writer }) {
            const { expectedRevision, targetId, commandId, sourcePosition, body, checkpoint } = delivery;
            const input = { targetId, commandId, sourcePosition, body, ...(checkpoint !== undefined && { checkpoint }) };
            checkDelivery(input, expectedRevision, target);
            const outcome = await prepare(input, () => { return translate(input, expectedRevision, ports); });
            if (outcome.reason) {
                await quarantine({ ...input, reason: outcome.reason });
                return { status: 'quarantined', reason: outcome.reason };
            }
            const receipt = await authority.commit(outcome.command, { writer });
            return { status: 'committed', receipt };
        }
    };
}
