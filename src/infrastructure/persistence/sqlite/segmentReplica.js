import { jsonDigest } from '../../replication/canonicalJSON.js';
import orderedTimeline from '../../../application/segmentState/orderedTimeline.js';

const schema = `
CREATE TABLE IF NOT EXISTS records (
    target TEXT, kind TEXT, id TEXT, body TEXT NOT NULL, PRIMARY KEY(target,kind,id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS phase_start ON records(target,json_extract(body,'$.start'),id)
    WHERE kind='segment' AND json_extract(body,'$.retired')=0;
CREATE INDEX IF NOT EXISTS phase_marks ON records(target,json_extract(body,'$.segmentId'))
    WHERE kind='annotation';
`;

function access(db) {
    db.exec(schema);
    const find = db.prepare('SELECT body FROM records WHERE target=? AND kind=? AND id=?');
    const save = db.prepare('INSERT OR REPLACE INTO records VALUES (?,?,?,?)');
    const remove = db.prepare('DELETE FROM records WHERE target=? AND kind=? AND id=?');
    return {
        get(scope, kind, id) { return JSON.parse(find.get(scope, kind, String(id))?.body ?? 'null'); },
        put(scope, kind, id, value) { save.run(scope, kind, String(id), JSON.stringify(value)); },
        remove(scope, kind, id) { remove.run(scope, kind, String(id)); }
    };
}

function actions(kv, target) {
    function put(kind, id, value) { kv.put(target, kind, id, value); }
    function get(kind, id) { return kv.get(target, kind, id); }
    return {
        current() { return get('meta', 'owner') ?? { epoch: 0, owner: null, pending: [], live: false }; },
        control(value) { put('meta', 'owner', value); },
        restore(rows) {
            for (const [kind, id, record] of rows) {
                if (get(kind, id)) { throw new Error('Duplicate restore record'); }
                put(kind, id, record);
            }
        },
        complete(head) {
            for (let i = 1; i <= head.revision; i += 1) {
                const event = get('event', i);
                if (!event || get('receipt', event.commandId)?.result?.position !== i) { return false; }
            }
            put('meta', 'head', { ...head, timeIndex: 1 });
            return true;
        },
        stage(offset, message) { put('pending', offset, message); },
        staged(offset) { return get('pending', offset); },
        finish({ offset, id }, result) {
            put('result', id, { ...get('result', id), result });
            kv.remove(target, 'pending', offset);
        },
        receipt(id) { return get('receipt', id); },
        revision(scope) { return kv.get(scope, 'meta', 'head')?.revision ?? 0; },
        commit({ command, head, event, receipt, fields }, request) {
            for (const row of event.segments) { put('segment', row.segmentId, row); }
            for (const mark of event.markup) { put('annotation', mark.annotationId, mark); }
            for (const [key, value] of fields) { put('field', key, value); }
            put('event', event.position, event);
            put('meta', 'head', { ...head, timeIndex: 1 });
            put('receipt', command.commandId, receipt);
            if (request) { put('prepared', command.commandId, { fingerprint: jsonDigest(request), outcome: { command } }); }
        }
    };
}

function priorResult(prior, digest) {
    return prior.digest === digest ? prior.result : 'ID_REUSED';
}

function alreadyApplied(kv, stream, offset) {
    const previous = kv.get('', 'cursor', stream);
    if (!Number.isSafeInteger(offset) || offset < 0 || (!previous && offset !== 0)) { throw new Error('Missing log prefix'); }
    if (previous && previous.offset >= offset) { return true; }

    return false;
}

function apply(kv, stream, offset, message, role) {
    const { targetId, id } = message;
    if (alreadyApplied(kv, stream, offset)) { return 'REPLAY'; }
    if (message.type === 'barrier' && role === 'reader') {
        kv.put('', 'cursor', stream, { offset });
        return 'CURRENT';
    }
    const prior = kv.get(targetId, 'result', id);
    const digest = jsonDigest({ message, role });
    const result = prior ? priorResult(prior, digest) :
        orderedTimeline(actions(kv, targetId), message, role, offset);
    if (!prior) { kv.put(targetId, 'result', id, { digest, result }); }
    kv.put(targetId, 'audit', offset, { id, result, role, digest });
    kv.put('', 'cursor', stream, { offset });
    return result;
}

function lineage(kv, target, segments) {
    const family = new Map();
    const queue = [...segments];
    while (queue.length) {
        const row = queue.pop();
        if (!row) { throw new Error('Missing timeline lineage'); }
        if (!family.has(row.segmentId)) {
            family.set(row.segmentId, row);
            for (const id of row.predecessorIds) { queue.push(kv.get(target, 'segment', id)); }
        }
    }
    return [...family.values()];
}

function selection(db, kv) {
    const sql = `SELECT body FROM records WHERE kind='segment' AND target=? AND json_extract(body,'$.retired')=0
        AND coalesce(json_extract(body,'$.data.phaseObservation'),0)=0`;
    const point = db.prepare(`${sql} AND id=?`);
    const latest = db.prepare(`${sql} ORDER BY json_extract(body,'$.start') DESC,id LIMIT 1`);
    const window = db.prepare(`${sql} AND json_extract(body,'$.start')<? AND
        (json_extract(body,'$.end') IS NULL OR json_extract(body,'$.end')>?) ORDER BY json_extract(body,'$.start'),id`);
    const marks = db.prepare("SELECT body FROM records WHERE target=? AND kind='annotation' AND json_extract(body,'$.segmentId')=? ORDER BY id");
    function parse(row) { return JSON.parse(row.body); }
    return function snapshot(target, query) {
        const { segmentId, from, to } = query;
        if (!segmentId && !query.latest && (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to)) {
            throw new RangeError('Invalid time window');
        }
        let rows;
        if (segmentId) { rows = point.all(target, segmentId); }
        else { rows = query.latest ? latest.all(target) : window.all(target, to, from); }
        const segments = rows.map(parse);
        const family = lineage(kv, target, segments);
        const markup = family.flatMap(row => { return marks.all(target, row.segmentId).map(parse); });
        return { position: actions(kv, target).revision(target), segments, lineage: family, markup };
    };
}

// One serialized writer per local SQLite file. The same transaction persists
// the journal position, receipts, all affected records and ownership.
export default function segmentReplica(db, stream) {
    if (typeof stream !== 'string' || !stream) { throw new TypeError('Stream incarnation required'); }
    const kv = access(db);
    const bound = kv.get('', 'meta', 'stream');
    if (bound && bound !== stream) { throw new Error('SQLite belongs to another log'); }
    kv.put('', 'meta', 'stream', stream);
    return {
        indexed: true,
        get: kv.get,
        cursor() { return kv.get('', 'cursor', stream)?.offset ?? null; },
        current(scope) { return { targetId: scope, ...actions(kv, scope).current() }; },
        readTarget(scope) { return kv.get(scope, 'meta', 'head') ?? { revision: 0, checkpoint: null, timeIndex: 1 }; },
        readSegment(scope, id) { return kv.get(scope, 'segment', id); },
        readReceipt(scope, id) { return kv.get(scope, 'receipt', id); },
        readChange(scope, position) { return kv.get(scope, 'event', position); },
        timelineSnapshot: selection(db, kv),
        apply(offset, message, role) {
            if (!message.targetId || !message.id || message.stream !== stream) { throw new Error('Wrong log scope'); }
            db.exec('BEGIN IMMEDIATE');
            try {
                const result = apply(kv, stream, offset, message, role);
                db.exec('COMMIT');
                return result;
            } catch (error) {
                db.exec('ROLLBACK');
                throw error;
            }
        }
    };
}
