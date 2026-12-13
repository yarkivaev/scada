const phaseKind = 'phase';
const markupFrames = new Set(['retag', 'split', 'split-family']);
const definitiveRefusals = new Set(['STALE_TARGET', 'STALE_ENTITY', 'SEGMENT_STATE_REPLACED']);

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

function validCurrent({ start, end, state, retired }) {
    return !retired && Number.isSafeInteger(start) && nonempty(state)
        && (end === null || Number.isSafeInteger(end) && end > start);
}

function sameGeometry(left, right) {
    return left.start === right?.start && left.end === right.end && left.state === right.state;
}

function geometryProblem(candidates, lineage, proposed) {
    const [current] = candidates;
    if (!candidates.every(validCurrent)) { return 'UNPROVEN_LEGACY_GEOMETRY'; }
    if (!candidates.every(match => { return sameGeometry(current, match); })) { return 'AMBIGUOUS_LEGACY_GEOMETRY'; }
    if (!sameGeometry(proposed, current) && !sameGeometry(proposed, lineage?.correction)) {
        return 'UNPROVEN_LEGACY_GEOMETRY';
    }
    if (proposed.state !== current.state) { return 'LEGACY_PHASE_REPLACEMENT_REQUIRED'; }
    return undefined;
}

function resolveIdentity(matches, lineage, proposed) {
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
    const reason = geometryProblem(candidates, lineage, proposed);
    if (reason) { return { reason }; }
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
    const geometry = { start, end: duration === 0 ? null : end, state: name };
    const reference = { targetId, machine, kind: phaseKind, start, expectedRevision, sourcePosition };
    const [matches, lineage] = await Promise.all([aliases(reference), sourceLineage({ ...reference, ...geometry })]);
    const identity = resolveIdentity(matches, lineage, geometry);
    if (identity.reason) { return identity; }
    return { command: {
        targetId,
        commandId,
        expectedRevision,
        segments: [{ ...identity, ...geometry }],
        retire: [],
        ...(checkpoint !== undefined && { checkpoint })
    } };
}

function quarantined(reason) {
    return { status: 'quarantined', reason };
}

async function recordQuarantine(quarantine, input, reason) {
    await quarantine.record({ ...input, reason });
    return quarantined(reason);
}

async function acceptPrepared(outcome, input, writer, { authority, quarantine }) {
    const prior = await quarantine.read(input.targetId, input.commandId);
    if (prior) { return quarantined(prior.reason); }
    if (outcome.reason) { return recordQuarantine(quarantine, input, outcome.reason); }
    try {
        const receipt = await authority.commit(outcome.command, { writer });
        return { status: 'committed', receipt };
    } catch (error) {
        if (!definitiveRefusals.has(error?.code)) { throw error; }
        return recordQuarantine(quarantine, input, error.code);
    }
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
 * Aliases return identity matches for a saved address, including prior starts.
 * Matches include { segmentId, revision, start, end, state } from the current
 * canonical geometry at the requested target revision. Source lineage can also
 * authorize exact proposed geometry with a correction field on a match, or
 * return { create: true } with proof of a new phase. Unmatched lineage returns
 * undefined. Saved time addresses provide no evidence of a correction.
 * State replacement requires an explicit canonical retirement and creation.
 * Quarantine reads and records terminal decisions by target and command IDs.
 * Definitive stale revisions are durable refusals. An uncertain commit retains
 * its original frozen command so authority can return its original receipt.
 * Operator changes go through the markup leader separately from phase frames.
 */
export default function legacyIdentity(ports) {
    const { target, prepare } = ports;
    return {
        async accept(delivery, { writer }) {
            const { expectedRevision, targetId, commandId, sourcePosition, body, checkpoint } = delivery;
            const input = { targetId, commandId, sourcePosition, body, ...(checkpoint !== undefined && { checkpoint }) };
            checkDelivery(input, expectedRevision, target);
            const outcome = await prepare(input, () => { return translate(input, expectedRevision, ports); });
            return acceptPrepared(outcome, input, writer, ports);
        }
    };
}
