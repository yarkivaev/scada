import segmentNormalize from '../../../domain/segment/normalize.js';
import { writeFence } from '../../persistence/pg/segmentWriteFence.js';
import { decodePhaseCoverage, decodeTimelineChange, decodeTimelineChanges } from '../../persistence/pg/timelineReplica.js';
import processingErrorLog from '../processingErrorLog.js';

/**
 * Codec for converting raw STOMP segment messages to PostgreSQL-ready records.
 *
 * @param {object} collector - Collector with accept() method
 * @returns {object} Codec with accept() method
 *
 * @example
 *   const codec = segmentCodec(collector);
 *   codec.accept({ destination: '/exchange/scada.segments', payload: '{"machine":"m2","name":"on","start":1700000000,"end":1700003600,"duration":3600}' });
 */
function familyRecord(parsed) {
    if (typeof parsed.machine !== 'string' || !Array.isArray(parsed.pieces) || parsed.pieces.length === 0) {
        throw new Error('split-family missing machine or pieces');
    }
    return {
        type: 'split-family',
        machine: parsed.machine,
        origin: parsed.origin,
        pieces: parsed.pieces.map((piece) => {
            return segmentNormalize({ ...piece, type: 'split', machine: parsed.machine });
        })
    };
}

const maxTransitionPieces = 128;

function transitionRecord(parsed) {
    if (typeof parsed.machine !== 'string' || !Array.isArray(parsed.pieces) ||
        parsed.pieces.length < 2 || parsed.pieces.length > maxTransitionPieces) {
        throw new Error('Invalid phase transition envelope');
    }
    const pieces = parsed.pieces.map((piece) => {
        return segmentNormalize({ ...piece, type: 'segment', kind: 'phase', machine: parsed.machine });
    });
    if (pieces.at(-1).duration !== 0 || pieces.slice(0, -1).some((piece, index) => {
        return piece.duration <= 0 || piece.end_time !== pieces[index + 1].start_time;
    })) {
        throw new Error('A phase transition must close adjacent phases and open the next');
    }
    return { type: 'phase-transition', machine: parsed.machine, pieces };
}

function correctionRows(items, machine) {
    if (!Array.isArray(items) || items.length > maxTransitionPieces) {
        throw new TypeError('Timeline correction has an invalid number of phases');
    }
    return items.map((row, index) => {
        const previous = items[index - 1];
        if (!row || !Number.isSafeInteger(row.start) || !Number.isSafeInteger(row.end) ||
            row.end < row.start || !Number.isFinite(row.duration) || row.duration < 0 ||
            (row.duration === 0 ? index !== items.length - 1 :
                row.end === row.start || Math.abs(1000 * row.duration - (row.end - row.start)) > 1)) {
            throw new TypeError('Invalid timeline correction phase geometry');
        }
        if (previous && (previous.end > row.start || previous.start >= row.start)) {
            throw new TypeError('Timeline correction phases overlap or are out of order');
        }
        return segmentNormalize({...row,type:'segment',kind:'phase',machine});
    });
}

function correctionRecord(body) {
    const {machine} = body;
    if (typeof machine !== 'string' || !machine || !(body.expected?.length || body.pieces?.length)) {
        throw new TypeError('Invalid timeline correction envelope');
    }
    return {type:body.type,machine,expected:correctionRows(body.expected,machine),
        pieces:correctionRows(body.pieces,machine)};
}

function persistedRecord(parsed) {
    if (Object.hasOwn(parsed,'phaseCoverage')) { throw new TypeError('Phase coverage requires a timeline replica delivery'); }
    if (parsed.type === 'split-family') { return familyRecord(parsed); }
    if (parsed.type === 'phase-transition') { return transitionRecord(parsed); }
    return segmentNormalize(parsed);
}

function timelineDelivery(body, committedOutputId, hasFence) {
    if (hasFence) { throw new TypeError('A timeline change must be a replica delivery'); }
    writeFence({outputId:committedOutputId});
    const record = body.type === 'timeline-correction' ? decodeTimelineChanges(body) : decodeTimelineChange(body);
    if (Object.hasOwn(body,'phaseCoverage')) {
        const coverage = decodePhaseCoverage(body.phaseCoverage,record.timelineChanges ?? [record.timelineChange]);
        if (record.timelineChange) {
            const {row} = record.timelineChange;
            if (!row || coverage.length !== 1 || coverage[0][0] !== Date.parse(row.start_time) ||
                coverage[0][1] !== Date.parse(row.end_time)) {
                throw new TypeError('Invalid observed phase replica coverage');
            }
        }
        record.phaseCoverage = coverage;
    }
    return {...record,committedOutputId,body};
}

function recoveredJoin(record, body) {
    if (Object.hasOwn(body,'recoveredTail')) {
        if (Object.hasOwn(body,'recoveredJoin') || body.recoveredTail !== true || record.type !== 'segment' ||
            record.kind !== 'phase' || ![body.start,body.end].every(Number.isSafeInteger) ||
            body.end <= body.start || body.duration !== (body.end-body.start)/1000) {
            throw new TypeError('Invalid recovered historical phase');
        }
        return {...record,recoveredTail:true};
    }
    if (!Object.hasOwn(body,'recoveredJoin')) { return record; }
    const {leftEnd,rightStart} = body.recoveredJoin ?? {};
    if (record.type !== 'segment' || record.kind !== 'phase' ||
        ![body.start,body.end,leftEnd,rightStart].every(Number.isSafeInteger) ||
        body.start > leftEnd || leftEnd >= rightStart || rightStart > body.end ||
        !Number.isFinite(body.duration) || (body.duration !== 0 && body.duration !== (body.end-body.start)/1000)) {
        throw new TypeError('Invalid recovered phase continuation');
    }
    return {...record,recoveredJoin:{leftEnd,rightStart}};
}

function processorDelivery(parsed, body, output) {
    if (Object.hasOwn(parsed,'fence') || Object.hasOwn(parsed,'committedOutputId') ||
        Object.hasOwn(body,'timelineChange') || Object.hasOwn(body,'timelineChanges') || Object.hasOwn(body,'phaseCoverage') ||
        ['segment-delete','timeline-correction'].includes(body.type)) {
        throw new TypeError('Invalid processor output envelope');
    }
    if (Object.hasOwn(body,'sealedReplay') && (body.type !== 'phase-correction' || body.sealedReplay !== true)) {
        throw new TypeError('Invalid sealed replay command');
    }
    const record = body.type === 'phase-correction' ? correctionRecord(body) : persistedRecord(body);
    if (body.sealedReplay) { record.sealedReplay = true; }
    return {...recoveredJoin(record,body),processorOutput:writeFence(output),body};
}

function fencedDelivery(record, body, fence) {
    writeFence(fence);
    if (typeof fence.revision !== 'string' || !/^[0-9]+$/u.test(fence.revision)) {
        throw new TypeError('Expected segment revision required');
    }
    return {...record,fence,body};
}

export function decodeSegmentBody(parsed) {
    const {fence,committedOutputId,processorOutput,...body} = parsed;
    delete body.epoch;
    if (Object.hasOwn(parsed,'processorOutput')) {
        return processorDelivery(parsed,body,processorOutput);
    }
    if (Object.hasOwn(body,'timelineChange') || Object.hasOwn(body,'timelineChanges') ||
        ['segment-delete','timeline-correction'].includes(body.type)) {
        return timelineDelivery(body,committedOutputId,Object.hasOwn(parsed,'fence'));
    }
    if (body.type === 'phase-correction' || Object.hasOwn(body,'recoveredJoin') || Object.hasOwn(body,'recoveredTail')) {
        throw new TypeError('Timeline correction requires processor output');
    }
    const record = persistedRecord(body);
    if (Object.hasOwn(parsed,'fence')) {
        return fencedDelivery(record,body,fence);
    }
    if (Object.hasOwn(parsed,'committedOutputId')) {
        writeFence({outputId:committedOutputId});
        return {...record,committedOutputId,body};
    }
    return record;
}

/** Decode once before admission so invalid envelopes never enter a transaction batch. */
export function decodeSegment(raw) {
    try {
        return decodeSegmentBody(JSON.parse(raw.payload));
    } catch (error) {
        error.permanent = true;
        throw error;
    }
}

export default function segmentCodec(collector) {
    if (!collector || typeof collector.accept !== 'function') {
        throw new Error('Collector must have an accept() method');
    }
    return {
        async accept(raw) {
            try { await collector.accept(decodeSegment(raw)); }
            catch (error) {
                processingErrorLog('segment_codec', error, { destination: raw.destination, payload: raw.payload });
                throw error;
            }
        }
    };
}
