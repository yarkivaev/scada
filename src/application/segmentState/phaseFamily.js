import { jsonDigest } from '../../infrastructure/replication/canonicalJSON.js';
import { commandError } from './segmentCommand.js';

export function jsonValue(value, fallback) {
    if (value === null || value === undefined || value === '') { return fallback; }
    return typeof value === 'string' ? JSON.parse(value) ?? fallback : value;
}

export function originOf(row) {
    const origin = row.name === 'off' && jsonValue(row.properties, {}).split_of;
    return origin ? Number(origin) : Number(new Date(row.start_time));
}

function shape(row) {
    return [row.name, Number(row.start_time), Number(row.duration) === 0 ? null : Number(row.end_time),
        jsonValue(row.tags, []), jsonValue(row.properties, {})];
}

export function phaseFamily(rows, origin) {
    if (!rows.length || Number(rows[0].start_time) !== origin || rows.some((row, i) => {
        return row.name !== rows[0].name || originOf(row) !== origin ||
            i && (Number(rows[i - 1].duration) === 0 || Number(rows[i - 1].end_time) !== Number(row.start_time));
    })) { return null; }
    const revision = parseInt(jsonDigest(rows.map(shape)).slice(0, 13), 16) + 1;
    return { revision, targetRevision: revision, segmentId: rows[0].segment_id, rows };
}

function invalid() { throw commandError('INVALID_ANNOTATION', 'Invalid downtime edit'); }

function checkPieces(input, rows, tail, open, now) {
    if (!Array.isArray(input.splits) || !input.splits.length || input.splits.length > 100) { invalid(); }
    let at = Number(rows[0].start_time);
    for (const [index, part] of input.splits.entries()) {
        const end = Date.parse(part.end);
        if (Date.parse(part.start) !== at || !(end > at) || typeof part.tag !== 'string' ||
            Boolean(part.open) !== (open && index === input.splits.length - 1)) { invalid(); }
        at = end;
    }
    if (open ? at > now + 5000 : at !== Number(tail.end_time)) { invalid(); }
}

export function assertEdit(family, input, now) {
    if (!family || family.segmentId !== input.segmentId || family.revision !== input.expectedRevision ||
        family.targetRevision !== input.targetRevision) {
        throw commandError('STALE_ENTITY', 'Reload the current phase before editing');
    }
    const { rows } = family;
    const tail = rows.at(-1);
    const open = Number(tail.duration) === 0;
    if (rows[0].name !== 'off' || input.annotationEdits !== undefined) { invalid(); }
    if (input.splits === undefined) {
        if (rows.length !== 1 || !Array.isArray(input.tags) || input.tags.some(tag => { return typeof tag !== 'string'; })) { invalid(); }
        return;
    }
    checkPieces(input, rows, tail, open, now);
}
