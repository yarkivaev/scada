import { commandError } from '../../../application/segmentState/segmentCommand.js';
import { jsonDigest } from '../../replication/canonicalJSON.js';

const outputIdPattern = /^[a-f0-9]{64}$/u;
const eventTypes = new Set(['segment', 'phase-transition', 'phase-correction']);

function badEvidence() { return commandError('BAD_REQUEST', 'Invalid worker checkpoint output evidence'); }
function conflict() { return commandError('CHECKPOINT_CONFLICT', 'Worker checkpoint output conflicts with durable state'); }

export function evidenceFields(input) {
    const { outputId, position, index, event, generation, task } = input;
    if (typeof outputId !== 'string' || !outputIdPattern.test(outputId)
        || !Number.isSafeInteger(position) || position < 0 || !Number.isSafeInteger(index) || index < 0
        || event?.processorOutput?.outputId !== outputId || event.processorOutput.generation !== generation
        || event.machine !== task.machineId || !eventTypes.has(event.type)) { throw badEvidence(); }
    return { outputId, position, index, event };
}

export function evidencePath(producer) {
    const path = producer?.evidencePrefix ?? '/scada/icht2-rehearsal/outputs';
    if (typeof path !== 'string' || !path.startsWith('/') || path.endsWith('/') || path.length > 240) {
        throw new TypeError('Invalid Supervisor evidence key prefix');
    }
    return path;
}

function scopedOutput({ id }, { task, position, index }) {
    return id?.position === position && id.index === index
        && id.task?.taskId === task.machineId && id.task.inputId === task.source && id.task.runId === task.runId;
}

function pendingCommand(checkpoint, identity) {
    return checkpoint?.pendingOutputs?.find(item => { return scopedOutput(item, identity); })?.value;
}

function publicationRows(command) {
    const { publication } = command ?? {};
    if (publication?.admitted !== true || !Array.isArray(publication.rows)) { return []; }
    return publication.rows;
}

function recoveredObservation(command) {
    const { eventId, channel, time, value } = command?.point ?? {};
    if (typeof eventId !== 'string' || !eventId || typeof channel !== 'string' || !channel
        || !Number.isSafeInteger(time) || !Number.isFinite(value)) { return {}; }
    return { observation: { eventId, channel, timeMs: time, value } };
}

function recoveryFields(row) {
    const { recoveredTail, recoveredJoin } = row ?? {};
    if (recoveredTail === undefined && recoveredJoin === undefined) { return undefined; }
    if (recoveredTail === true && recoveredJoin === undefined && row.duration > 0) { return { recoveredTail }; }
    const { leftEnd, rightStart } = recoveredJoin ?? {};
    if (recoveredTail !== undefined || !Number.isSafeInteger(leftEnd) || !Number.isSafeInteger(rightStart)
        || leftEnd >= rightStart || Object.keys(recoveredJoin ?? {}).length !== 2) { throw badEvidence(); }
    return { recoveredJoin: { leftEnd, rightStart } };
}

function withoutMetadata({ processorOutput, ...event }) {
    void processorOutput;
    return event;
}

function sameRecovery(row, event) {
    const saved = recoveryFields(row);
    const wire = recoveryFields(event);
    return saved?.recoveredTail === wire?.recoveredTail
        && saved?.recoveredJoin?.leftEnd === wire?.recoveredJoin?.leftEnd
        && saved?.recoveredJoin?.rightStart === wire?.recoveredJoin?.rightStart;
}

function sourceMatches(row, event) {
    return row?.name === event.name && Date.parse(row.start_time) === event.start && Date.parse(row.end_time) === event.end
        && row.duration === event.duration && (row.kind ?? 'phase') === (event.kind ?? 'phase')
        && sameRecovery(row, event);
}

function wirePhase(row, machine) {
    const { type, status, name, start, end, kind, duration } = row ?? {};
    if (type !== 'segment' || row.machine !== machine || (kind !== undefined && kind !== 'phase')
        || typeof name !== 'string' || !name.trim() || name.length > 160
        || !Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end < start
        || !Number.isFinite(duration) || duration < 0) {
        throw badEvidence();
    }
    if (duration === 0 ? status !== 'pending' : status !== 'completed' || end === start || Math.abs(1000 * duration - (end - start)) > 1) {
        throw badEvidence();
    }
    const recovery = recoveryFields(row);
    const join = recovery?.recoveredJoin;
    if (join && (join.leftEnd <= start || join.rightStart > end || (duration > 0 && join.rightStart === end))) { throw badEvidence(); }
    return { start, end: duration === 0 ? null : end };
}

function ordinaryCoverage(event) {
    if (event.type === 'segment') { return wirePhase(event, event.machine); }
    if (!Array.isArray(event.pieces) || event.pieces.length < 2 || event.pieces.length > 32) { throw badEvidence(); }
    if (event.pieces.some(recoveryFields)) { throw badEvidence(); }
    const pieces = event.pieces.map(piece => { return wirePhase(piece, event.machine); });
    if (pieces.at(-1).end !== null || pieces.slice(1).some((piece, index) => { return pieces[index].end !== piece.start; })) {
        throw badEvidence();
    }
    return { start: pieces[0].start, end: null };
}

function matchesContent(prior, checkpoint, eventDigest) {
    return prior.eventDigest === eventDigest && prior.checkpoint?.outputId === checkpoint.outputId
        && prior.checkpoint.position === checkpoint.position && prior.checkpoint.index === checkpoint.index;
}

function newCoverage(event, rows, eventDigest) {
    const matching = event.type === 'segment'
        ? rows.some(row => { return sourceMatches(row, event); })
        : rows.some(row => { return row?.type === event.type && jsonDigest(row) === eventDigest; });
    if (!matching) { throw badEvidence(); }
    return event.type === 'phase-correction' ? undefined : ordinaryCoverage(event);
}

function earlierRecoveredTail(checkpoint, identity, start) {
    if (identity.index === 0 || checkpoint.position !== identity.position) { return undefined; }
    const previous = publicationRows(pendingCommand(checkpoint, { ...identity, index: identity.index - 1 })).at(-1);
    if (previous) { return previous.recoveredTail === true ? previous : undefined; }
    const recovered = Object.values(checkpoint.state?.lastClosed ?? {}).flat()
        .filter(row => { return row?.recoveredTail === true && Date.parse(row.end_time) < start; })
        .sort((a, b) => { return Date.parse(b.end_time) - Date.parse(a.end_time); });
    return recovered.length === 1 || Date.parse(recovered[0]?.end_time) > Date.parse(recovered[1]?.end_time)
        ? recovered[0] : undefined;
}

function closedPredecessor(event, rows, checkpoint, identity) {
    if (event.type !== 'segment' || event.status !== 'pending') { return undefined; }
    const index = rows.findIndex(row => { return sourceMatches(row, event); });
    const prior = index === 0 ? earlierRecoveredTail(checkpoint, identity, event.start) : rows[index - 1];
    if ((prior?.kind ?? 'phase') !== 'phase' || typeof prior?.name !== 'string' || !prior.name.trim()
        || !(prior.duration > 0) || prior.recoveredJoin !== undefined) { return undefined; }
    const start = Date.parse(prior.start_time);
    const end = Date.parse(prior.end_time);
    if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || end <= start || end >= event.start) { return undefined; }
    return { start, end, state: prior.name };
}

function predecessorEvidence(event, rows, checkpoint, identity) {
    const predecessor = closedPredecessor(event, rows, checkpoint, identity);
    return predecessor ? { predecessor } : {};
}

export function buildWorkerCheckpointEvidence({ identity, stored, prior, producerTargetId, witness, first = identity.position === 0 && identity.index === 0 }) {
    const { generation, outputId, position, index, event } = identity;
    if (witness?.revision !== generation || witness.checkpoint?.generation !== generation) {
        throw commandError('STALE_OWNERSHIP', 'Supervisor producer generation is no longer current');
    }
    const rows = publicationRows(pendingCommand(stored, identity));
    if (!rows.length) { throw conflict(); }
    const content = withoutMetadata(event);
    const eventDigest = jsonDigest(content);
    const checkpoint = { outputId, position, index };
    if (prior && (!matchesContent(prior, checkpoint, eventDigest) || prior.generation > generation
        || prior.producerRevision?.targetId !== producerTargetId)) { throw conflict(); }
    const coverage = newCoverage(content, rows, eventDigest);
    const recovery = event.type === 'segment' ? recoveryFields(content) : undefined;
    const starts = first && !recovery && stored.pendingOutputs?.[0] && scopedOutput(stored.pendingOutputs[0], identity)
        && event.type === 'segment' && sourceMatches(rows[0], event);
    return {
        ...prior, generation, producerRevision: { targetId: producerTargetId, expectedRevision: generation },
        checkpoint, eventDigest, ...(coverage !== undefined && { coverage }), ...(starts && { bootstrapStart: coverage.start }),
        ...predecessorEvidence(event, rows, stored, identity), ...(recovery && { recovery, ...recoveredObservation(pendingCommand(stored, identity)) })
    };
}
