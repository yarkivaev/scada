import { combineMetrics, metricBlock, unpackMetrics } from './metricBlock.js';
import { telemetryReceipt } from '../../sync/telemetryBatch.js';
import { deflateRawSync, inflateRawSync } from 'node:zlib';
import { isDeepStrictEqual } from 'node:util';

const width = 60000000;
function slot(time) { return Math.floor(time / width); }

function groups(records) {
    const result = new Map();
    for (const row of records) {
        const minute = slot(row.observedAtUs);
        const key = JSON.stringify([row.topic, minute]);
        if (!result.has(key)) { result.set(key, { topic: row.topic, minute, points: [] }); }
        result.get(key).points.push(row);
    }
    return result.values();
}

function write(db, batch, policy) {
    const load = db.prepare('SELECT body,checksum FROM metric_blocks WHERE topic=? AND minute=?');
    const store = db.prepare('INSERT OR REPLACE INTO metric_blocks VALUES (?,?,?,?)');
    const conflict = db.prepare('INSERT INTO metric_conflicts VALUES (?,?,?,?,?,?)');
    for (const { topic, minute, points } of groups(batch.records)) {
        const current = load.get(topic, minute);
        const { rows, conflicts } = combineMetrics(current ? unpackMetrics(current) : [], points, policy);
        for (const { before, point } of conflicts) {
            conflict.run(batch.batchId, point.position, point.ordinal, topic, before.valueBits, point.valueBits);
        }
        const { body, checksum } = metricBlock(rows);
        store.run(topic, minute, body, checksum);
    }
}

function initialize(db, source, policy) {
    db.pragma('synchronous = FULL');
    db.exec(`CREATE TABLE IF NOT EXISTS metric_head (
        id INTEGER PRIMARY KEY CHECK(id=1),source TEXT,policy TEXT,position INTEGER,delivered INTEGER);
        CREATE TABLE IF NOT EXISTS metric_blocks (
        topic TEXT,minute INTEGER,body BLOB,checksum TEXT,PRIMARY KEY(topic,minute)) WITHOUT ROWID;
        CREATE TABLE IF NOT EXISTS metric_conflicts (
        batch TEXT,position INTEGER,ordinal INTEGER,topic TEXT,original TEXT,incoming TEXT,PRIMARY KEY(batch,position,ordinal));
        CREATE TABLE IF NOT EXISTS metric_batches (
        id TEXT UNIQUE,first INTEGER PRIMARY KEY,last INTEGER UNIQUE,digest TEXT,body BLOB);`);
    db.prepare('INSERT OR IGNORE INTO metric_head VALUES (1,?,?,NULL,NULL)').run(source, policy);
}

function verifyGeneration(db, source, policy) {
    const row = db.prepare('SELECT * FROM metric_head WHERE id=1').get();
    if (!row || row.source !== source || row.policy !== policy) { throw new Error('Different metric index generation'); }
}

function readBatch(row) {
    if (!row) { return null; }
    const batch = JSON.parse(inflateRawSync(row.body, { maxOutputLength: 16777216 }).toString());
    if (telemetryReceipt(batch).digest !== row.digest) { throw new Error('Damaged telemetry batch'); }
    return batch;
}

function* readRange(db, first, last) {
    if (!Number.isSafeInteger(first) || first < 0 || !Number.isSafeInteger(last) || last < first) {
        throw new Error('Invalid replay interval');
    }
    const query = db.prepare('SELECT * FROM metric_batches WHERE first>=? AND last<=? ORDER BY first');
    if (!db.prepare('SELECT 1 FROM metric_batches WHERE first=?').get(first) ||
        !db.prepare('SELECT 1 FROM metric_batches WHERE last=?').get(last)) { throw new Error('Unknown replay boundary'); }
    let previous;
    for (const row of query.iterate(first, last)) {
        const batch = readBatch(row);
        if (previous !== undefined && batch.previousLast !== previous) { throw new Error('Broken replay chain'); }
        previous = batch.last;
        yield batch;
    }
    if (previous !== last) { throw new Error('Incomplete replay interval'); }
}

function delivery(db) {
    const find = db.prepare('SELECT id AS batchId,last,digest FROM metric_batches WHERE id=?');
    const advance = db.prepare('UPDATE metric_head SET delivered=?');
    const oldest = db.prepare('SELECT * FROM metric_batches WHERE first > COALESCE((SELECT delivered FROM metric_head),-1) ORDER BY first LIMIT 1');
    return {
        next() { return readBatch(oldest.get()); },
        readRange: readRange.bind(null, db),
        confirm: db.transaction(receipt => {
            const saved = find.get(receipt.batchId);
            if (!saved || !isDeepStrictEqual(saved, receipt)) { throw new Error('Invalid telemetry receipt'); }
            const row = oldest.get();
            if (!row || receipt.last < row.first) { return; }
            if (row.id !== receipt.batchId) { throw new Error('Out of order telemetry receipt'); }
            advance.run(receipt.last);
        }).immediate
    };
}

function* range(db, topic, from, through) {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(through) || from > through) { throw new Error('Invalid metric range'); }
    const select = db.prepare('SELECT body,checksum FROM metric_blocks WHERE topic=? AND minute BETWEEN ? AND ? ORDER BY minute');
    for (const row of select.iterate(topic, slot(from), slot(through))) {
        for (const point of unpackMetrics(row)) {
            if (point.observedAtUs >= from && point.observedAtUs <= through) { yield point; }
        }
    }
}

function persist(db, batch, receipt, policy) {
    const raw = Buffer.from(JSON.stringify(batch));
    if (raw.length > 16777216) { throw new Error('Oversized telemetry batch'); }
    write(db, batch, policy);
    db.prepare('INSERT INTO metric_batches VALUES (?,?,?,?,?)').run(batch.batchId, batch.first, batch.last, receipt.digest, deflateRawSync(raw));
    db.prepare('UPDATE metric_head SET position=?').run(batch.last);
}

function priorPoint(db, topic, time) {
    const limit = time === Infinity ? Number.MAX_SAFE_INTEGER : time;
    if (!Number.isSafeInteger(limit)) { throw new Error('Invalid metric time'); }
    const query = db.prepare('SELECT body,checksum FROM metric_blocks WHERE topic=? AND minute<=? ORDER BY minute DESC LIMIT 2');
    for (const block of query.all(topic, slot(limit))) {
        const point = unpackMetrics(block).reverse().find(row => { return row.observedAtUs < time; });
        if (point) { return point; }
    }
    return null;
}

// One database per authenticated source generation. The host supplies topic ownership.
// Encoded input remains available for exact replay independently of the query policy.
export default function metricIndex(db, { sourceId, incarnation, policy, owns }) {
    if (!['first', 'max'].includes(policy) || typeof owns !== 'function') { throw new Error('Missing metric scope'); }
    const source = JSON.stringify([sourceId, incarnation]);
    if (!db.readonly) { initialize(db, source, policy); }
    verifyGeneration(db, source, policy);
    function cursor() { return db.prepare('SELECT position FROM metric_head').get().position; }
    const query = { cursor, before: priorPoint.bind(null, db), range: range.bind(null, db) };
    if (db.readonly) { return query; }
    const apply = db.transaction(batch => {
        const receipt = telemetryReceipt(batch);
        if (batch.sourceId !== sourceId || batch.incarnation !== incarnation ||
            !batch.records.every(row => { return owns(row.topic); })) { throw new Error('Foreign telemetry'); }
        const saved = db.prepare('SELECT digest FROM metric_batches WHERE id=?').get(batch.batchId);
        if (saved && saved.digest !== receipt.digest) { throw new Error('Conflicting telemetry batch'); }
        if (saved) { return receipt; }
        if (cursor() !== batch.previousLast) { throw new Error('Telemetry gap'); }
        persist(db, batch, receipt, policy);
        return receipt;
    });
    return { ...query, apply: apply.immediate, ...delivery(db) };
}
