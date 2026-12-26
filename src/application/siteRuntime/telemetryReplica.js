import { unpack } from './measurementCommit.js';
import { isDeepStrictEqual } from 'node:util';
import metricIndex from '../../infrastructure/persistence/sqlite/metricIndex.js';
import { telemetryReceipt } from '../../infrastructure/sync/telemetryBatch.js';
import { restorePage } from './measurementRecovery.js';

function requireValid(condition) {
    if (!condition) { throw new Error('Invalid telemetry journal'); }
}

function expectedReceipt(index) {
    const batch = index.next();
    return batch ? telemetryReceipt(batch) : null;
}

function consume(index, entry, role) {
    if (role === 'reader' && entry.type === 'barrier') { return 'CURRENT'; }
    if (role === 'delivery' && entry.type === 'confirm') {
        if (!entry.receipt || !isDeepStrictEqual(entry.receipt, expectedReceipt(index))) { return 'DENIED'; }
        index.confirm(entry.receipt);
        return 'CONFIRMED';
    }
    if (role !== 'collector' || entry.type !== 'interval') { return 'DENIED'; }
    const batch = unpack(entry);
    requireValid(batch.records.length <= 256);
    // The first committed interval wins, including when two timers fire
    // with different group sizes. A stale collector must reopen at the head.
    if (batch.previousLast !== index.cursor()) { return 'STALE'; }
    return index.apply(batch);
}

function shadowReader(db, index) {
    // Shadow readers carry the end of a complete interval, independently
    // of live delivery. Never round a cursor inside a batch to the next one.
    const following = db.prepare('SELECT first,last FROM metric_batches WHERE first>? ORDER BY first LIMIT 1');
    const boundary = db.prepare('SELECT first FROM metric_batches WHERE last=?');
    return function replay(after) {
        requireValid(after === null || (Number.isSafeInteger(after) && after >= 0 && boundary.get(after)));
        const row = following.get(after ?? -1);
        if (!row) { requireValid(after === index.cursor()); return null; }
        const [batch] = index.readRange(row.first, row.last);
        requireValid(batch.previousLast === after);
        return batch;
    };
}

function fenced(db, targetId, index) {
    db.exec('CREATE TABLE IF NOT EXISTS online_owner (singleton INTEGER PRIMARY KEY CHECK(singleton=1),revision TEXT,worker TEXT)');
    const current = db.prepare('SELECT revision,worker FROM online_owner');
    const save = db.prepare('INSERT OR REPLACE INTO online_owner VALUES (1,?,?)');
    return function apply(entry, role) {
        if (role === 'collector') {
            const { revision, worker } = entry.owner ?? {};
            const owner = current.get();
            if (typeof revision !== 'string' || !/^[1-9]\d{0,19}$/u.test(revision) ||
                typeof worker !== 'string' || !worker.length || worker.length > 240 || entry.targetId !== targetId) { return 'DENIED'; }
            if (entry.type === 'claim') {
                if (BigInt(revision) <= BigInt(owner?.revision ?? 0)) { return 'STALE'; }
                save.run(revision, worker);
                return 'OWNED';
            }
            if (owner?.revision !== revision || owner.worker !== worker) { return 'STALE'; }
        }
        return consume(index, entry, role);
    };
}

function prepareHead(db, index, stream, owned, requireOwner) {
    const scope = JSON.stringify([stream, [...owned].sort(), ...(requireOwner ? [true] : [])]);
    db.exec('CREATE TABLE IF NOT EXISTS online_head (id INTEGER PRIMARY KEY CHECK(id=1),scope TEXT,offset INTEGER)');
    const head = db.prepare('SELECT * FROM online_head');
    if (!head.get()) {
        requireValid(index.cursor() === null);
        db.prepare('INSERT INTO online_head VALUES (1,?,NULL)').run(scope);
    }
    requireValid(scope === head.get().scope);
    function cursor() { return head.get().offset; }
    const save = db.prepare('UPDATE online_head SET offset=?');
    return { cursor, save };
}

function open(stream, { db, sourceId, incarnation, topics, policy, observe, requireOwner = false }) {
    const targetId = `${sourceId}/${incarnation}`;
    const owned = new Set(topics);
    const index = metricIndex(db, { sourceId, incarnation, policy, owns: topic => { return owned.has(topic); } });
    const { cursor, save } = prepareHead(db, index, stream, owned, requireOwner);
    let interval;
    const sink = observe ? { ...index, apply(batch) {
        const receipt = index.apply(batch);
        interval = batch.records;
        return receipt;
    } } : index;
    const dispatch = requireOwner ? fenced(db, targetId, sink) : consume.bind(null, sink);
    const apply = db.transaction((offset, entry, role) => {
        if (cursor() !== null && offset <= cursor()) { return 'REPLAY'; }
        const result = dispatch(entry, role);
        save.run(offset);
        return result;
    });
    function anchor() {
        const last = index.cursor();
        if (last === null) { return null; }
        const { first } = db.prepare('SELECT first FROM metric_batches WHERE last=?').get(last);
        const [batch] = index.readRange(first, last);
        return batch.records.at(-1);
    }
    function commit(offset, entry, role, defer) {
        interval = undefined;
        const result = apply.immediate(offset, entry, role);
        if (interval && defer) { defer(observe, interval); }
        else if (interval) { observe(interval); }
        return result;
    }
    const write = db.transaction((items, notifications) => {
        for (const item of items) {
            commit(item.offset, item.entry, item.role, (notify, records) => {
                notifications.set(item, () => { notify(records); });
            });
        }
    });
    return { targetId, index, cursor, anchor, replay: shadowReader(db, index), apply: commit, writePage: write.immediate };
}

// Every source has its own atomic SQLite checkpoint in a shared signed stream.
// On recovery replay from the oldest checkpoint. Losing one disk requires
// replay from the very beginning, never from another source's newer head.
export function telemetryReplica(stream, sources) {
    requireValid(typeof stream === 'string' && stream.length > 0 && sources.length > 0);
    const topics = sources.flatMap(source => { return source.topics; });
    requireValid(new Set(topics).size === topics.length);
    const targets = new Map();
    for (const source of sources) {
        const target = open(stream, source);
        requireValid(!targets.has(target.targetId) && source.topics.length > 0);
        targets.set(target.targetId, target);
    }
    const positions = [...targets.values()].map(target => { return target.cursor(); });
    let last = positions.includes(null) ? null : Math.min(...positions);
    function index(id) {
        requireValid(targets.has(id));
        return targets.get(id).index;
    }
    function apply(offset, entry, role) {
        requireValid(Number.isSafeInteger(offset) && offset >= 0 && (last !== null || offset === 0) &&
            entry.stream === stream && targets.has(entry.targetId));
        if (last !== null && offset <= last) { return 'REPLAY'; }
        const result = targets.get(entry.targetId).apply(offset, entry, role);
        last = offset;
        return result;
    }
    async function restore(entries, pause) {
        const page = last !== null && entries[0].offset === last ? entries.slice(1) : entries;
        const before = last;
        const after = await restorePage(stream, targets, before, page, pause);
        requireValid(last === before);
        last = after;
    }
    return { index, apply, restore, replay(id, after) { return targets.get(id).replay(after); },
        anchor(id) { return targets.get(id).anchor(); }, cursor() { return last; }, readTarget(id) { return { revision: index(id).cursor() }; } };
}
