import { checkArchive, retireCommands } from './commandArchive.js';
import { randomUUID } from 'node:crypto';
import { markupFieldKey } from '../../../application/segmentState/segmentMarkupEdits.js';
import { commandError } from '../../../application/segmentState/segmentCommand.js';
import { jsonDigest } from '../../replication/canonicalJSON.js';
import { checkIndex, indexWrites } from './segmentTimelineIndex.js';
import segmentTimelineReader from './segmentTimelineReader.js';
import segmentTargetSnapshot from './segmentTargetSnapshot.js';

const emptyHead = Object.freeze({ revision: 0, checkpoint: null });

function encoded(value) { return Buffer.from(value).toString('base64'); }
function decode(row) { return row ? JSON.parse(Buffer.from(row.value, 'base64').toString()) : null; }
function keyPart(value) {
    if (typeof value !== 'string' || !value || value.length > 240) { throw new TypeError('Invalid segment state key'); }
    return encodeURIComponent(value);
}
function range(key) { return { request_range: { key: encoded(key) } }; }
function put(key, value, lease) {
    return { request_put: { key: encoded(key), value: encoded(JSON.stringify(value)), ...(lease && { lease }) } };
}
function missing(key) { return { key: encoded(key), target: 'VERSION', result: 'EQUAL', version: '0' }; }
function version(key, revision) {
    return revision ? { key: encoded(key), target: 'MOD', result: 'EQUAL', mod_revision: revision } : missing(key);
}
function fence(key, token) {
    if (typeof token?.session !== 'string' || !token.session || !/^\d+$/u.test(token.lease)) {
        throw commandError('WRITER_REQUIRED', 'A current lease and writer session are required');
    }
    const address = encoded(key);
    return [
        { key: address, target: 'LEASE', result: 'EQUAL', lease: token.lease },
        { key: address, target: 'VALUE', result: 'EQUAL', value: encoded(JSON.stringify(token.session)) }
    ];
}
function journal(root, position) {
    if (!Number.isSafeInteger(position) || position < 1) { throw new TypeError('Invalid segment state position'); }
    return `${root}/journal/${String(position).padStart(16, '0')}`;
}
function receipt(root, id) { return `${root}/receipts/${keyPart(id)}`; }
function prepared(root, id) { return `${root}/prepared/${keyPart(id)}`; }
function segment(root, id) { return `${root}/segments/${keyPart(id)}`; }
function annotation(root, id) { return `${root}/annotations/${keyPart(id)}`; }
function markupField(root, { segmentId, field }) {
    return `${root}/markup-fields/${keyPart(segmentId)}/${keyPart(field)}`;
}
function referenced(command) {
    return [...new Set([...command.segments, ...command.retire, ...command.markup].map(row => { return row.segmentId ?? row.importId; }).filter(Boolean))];
}
function rowsFromTxn(response, count) {
    if (response.succeeded !== true || response.responses?.length !== count) { throw new Error('Invalid etcd read transaction result'); }
    return response.responses.map(row => {
        if (!row.response_range) { throw new Error('etcd read transaction did not return a range'); }
        return row.response_range.kvs?.[0] ?? null;
    });
}

async function readView(call, target, command, archive) {
    const root = target(command.targetId);
    const segmentIds = referenced(command);
    const annotationIds = command.markup.flatMap(row => { return row.annotationId ? [row.annotationId] : []; });
    const sources = command.sourceRevisions.map(source => { return `${target(source.targetId)}/head`; });
    const fieldKeys = new Map(command.markup.filter(row => { return row.field !== undefined; }).map(row => {
        return [markupFieldKey(row), markupField(root, row)];
    }));
    const keys = [`${root}/command-archive`, `${root}/head`, receipt(root, command.commandId), ...segmentIds.map(id => { return segment(root, id); }),
        ...annotationIds.map(id => { return annotation(root, id); }), ...sources, ...fieldKeys.values()];
    const result = await call('/v3/kv/txn', { compare: [], success: keys.map(range), failure: [] });
    const [marker, head, stored, ...rows] = rowsFromTxn(result, keys.length);
    const guard = checkArchive(root, archive, marker);
    const prior = decode(stored) ?? (guard.token ? await archive.read(keys[2], guard.token) : null);
    return {
        archiveCheck: guard.compare, head: decode(head) ?? emptyHead, version: head?.mod_revision, receipt: prior,
        segments: new Map(segmentIds.map((id, index) => { return [id, decode(rows[index])]; })),
        markup: new Map(annotationIds.map((id, index) => { return [id, decode(rows[segmentIds.length + index])]; })),
        fieldKeys,
        markupFields: new Map([...fieldKeys.keys()].map((key, index) => {
            return [key, decode(rows[segmentIds.length + annotationIds.length + sources.length + index]) ?? []];
        })),
        dependencies: sources.map((key, index) => {
            const row = rows[segmentIds.length + annotationIds.length + index];
            return { key, version: row?.mod_revision, position: decode(row)?.revision ?? 0,
                expected: command.sourceRevisions[index].expectedRevision };
        })
    };
}

async function advancePublished(call, root, position) {
    const key = `${root}/published`;
    const { kvs } = await call('/v3/kv/range', range(key).request_range);
    const row = kvs?.[0];
    const previous = decode(row) ?? 0;
    if (previous >= position) { return true; }
    if (previous !== position - 1) { return false; }
    const event = await call('/v3/kv/range', range(journal(root, position)).request_range);
    if (!event.kvs?.length) { return false; }
    const result = await call('/v3/kv/txn', { compare: [version(key, row?.mod_revision)],
        success: [put(key, position)], failure: [] });
    return result.succeeded === true;
}

async function elect(call, key, ttl, previous) {
    const compare = previous ? fence(key, previous) : [missing(key)];
    const { ID: lease } = await call('/v3/lease/grant', { TTL: String(ttl) });
    const session = previous?.session ?? randomUUID();
    const result = await call('/v3/kv/txn', { compare, success: [put(key, session, lease)], failure: [] });
    if (result.succeeded === true) { return { session, lease }; }
    await call('/v3/lease/revoke', { ID: lease });
    return null;
}

async function lookup(call, root, key, archive) {
    const success = [range(`${root}/command-archive`), range(key)];
    const [marker, entry] = rowsFromTxn(await call('/v3/kv/txn', { compare: [], success, failure: [] }), 2);
    const { token, compare } = checkArchive(root, archive, marker);
    const record = decode(entry) ?? (token ? await archive.read(key, token) : null);
    return { record, compare };
}

async function readPrepared(call, root, request, archive) {
    const key = prepared(root, request.commandId);
    const fingerprint = jsonDigest(request);
    const { record, compare } = await lookup(call, root, key, archive);
    if (record && record.fingerprint !== fingerprint) {
        throw commandError('COMMAND_ID_REUSED', 'Command ID was already used for different input');
    }
    return { key, fingerprint, compare, outcome: record?.outcome ?? null };
}

async function prepareCommand(call, root, request, build, archive) {
    const { key, fingerprint, compare, outcome: prior } = await readPrepared(call, root, request, archive);
    if (prior) { return prior; }
    const outcome = await build();
    const record = { fingerprint, outcome };
    if (!outcome || Buffer.byteLength(JSON.stringify(record)) > 128 * 1024) {
        throw commandError('COMMAND_CAPACITY', 'Cannot persist prepared command outcome');
    }
    const decision = await call('/v3/kv/txn', { compare: [missing(key), compare], success: [put(key, record)], failure: [] });
    if (decision.succeeded === true) { return outcome; }
    const { outcome: saved } = await readPrepared(call, root, request, archive);
    if (!saved) { throw commandError('CONFLICT', 'Prepared command disappeared during admission'); }
    return saved;
}

function decisionChecks(root, markupKey, command, tokens, view) {
    return [
        ...fence(`${root}/writer`, tokens.writer), ...(command.markup.length ? fence(markupKey, tokens.markup) : []),
        ...(tokens.processing ? [{ key: encoded(tokens.processing.key), target: 'VALUE', result: 'EQUAL',
            value: tokens.processing.value }] : []),
        view.archiveCheck, version(`${root}/head`, view.version), missing(receipt(root, command.commandId)),
        ...view.dependencies.map(source => { return version(source.key, source.version); })
    ];
}

async function refuse(call, root, markupKey, { command, tokens, view, receipt: saved }) {
    const result = await call('/v3/kv/txn', {
        compare: decisionChecks(root, markupKey, command, tokens, view),
        success: [put(receipt(root, command.commandId), saved)],
        failure: []
    });
    return result.succeeded === true;
}

export default function etcdSegmentStore(call, { prefix = '/scada/segment-state', ttl = 15, indexed = false, commandArchive: archive } = {}) {
    if (typeof prefix !== 'string' || !prefix.startsWith('/') || prefix.endsWith('/') || !Number.isSafeInteger(ttl) || ttl <= 0) {
        throw new TypeError('Invalid segment state store options');
    }
    const markupKey = `${prefix}/markup-writer`;
    function target(id) { return `${prefix}/targets/${keyPart(id)}`; }
    async function get(key) {
        const result = await call('/v3/kv/range', range(key).request_range);
        return decode(result.kvs?.[0]);
    }
    async function commit({ command, tokens, view, head, event, markupFields, receipt: saved }) {
        const root = target(command.targetId);
        checkIndex(view.head,indexed);
        const headKey = `${root}/head`;
        const receiptKey = receipt(root, command.commandId);
        const success = [
            put(headKey, indexed ? {...head,timeIndex:1} : head), put(receiptKey, saved), put(journal(root, head.revision), event),
            ...(indexed ? indexWrites(root,event,view) : []),
            ...event.segments.map(row => { return put(segment(root, row.segmentId), row); }),
            ...event.markup.map(row => { return put(annotation(root, row.annotationId), row); }),
            ...[...markupFields].map(([id, intervals]) => { return put(view.fieldKeys.get(id), intervals); })
        ];
        if (success.length > 128) { throw commandError('COMMAND_CAPACITY','Indexed command exceeds the etcd transaction limit'); }
        const result = await call('/v3/kv/txn', { compare: decisionChecks(root, markupKey, command, tokens, view), success, failure: [] });
        return result.succeeded === true;
    }
    return {
        claimTarget(id) { return elect(call, `${target(id)}/writer`, ttl); },
        claimMarkup() { return elect(call, markupKey, ttl); },
        renewTarget(id, token) { return elect(call, `${target(id)}/writer`, ttl, token); },
        renewMarkup(token) { return elect(call, markupKey, ttl, token); },
        release(token) { return call('/v3/lease/revoke', { ID: token.lease }); },
        async readTarget(id) { return await get(`${target(id)}/head`) ?? emptyHead; },
        ...(indexed && { indexed:true, timelineSnapshot(id,selection) { return segmentTimelineReader(call,target(id),selection); } }),
        readSnapshot(id,{limit}) { return segmentTargetSnapshot(call,target(id),limit); },
        readSegment(id, key) { return get(segment(target(id), key)); },
        readChange(id, position) { return get(journal(target(id), position)); },
        async publishedPosition(id) { return await get(`${target(id)}/published`) ?? 0; },
        advancePublished(id, position) { return advancePublished(call, target(id), position); },
        async readReceipt(id, commandId) { return (await lookup(call, target(id), receipt(target(id), commandId), archive)).record; },
        async readPreparedCommand(request) { return (await readPrepared(call, target(request.targetId), request, archive)).outcome; },
        prepareCommand(request, build) { return prepareCommand(call, target(request.targetId), request, build, archive); },
        retireCommands(id, kind, keep) { return retireCommands(call, target(id), archive, kind, keep); },
        readForCommit(command) { return readView(call, target, command, archive); },
        commit,
        refuse(transaction) { return refuse(call, target(transaction.command.targetId), markupKey, transaction); }
    };
}
