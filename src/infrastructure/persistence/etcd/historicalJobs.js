import { z } from 'zod';
import { commandError } from '../../../application/segmentState/segmentCommand.js';
import { jsonDigest } from '../../replication/canonicalJSON.js';

const id = z.string().min(1).max(240);
const routeName = z.enum(['local', 'central']);
const updateShape = z.strictObject({
    status: z.enum(['delivered', 'insufficient-data', 'committed', 'unchanged']).optional(),
    proposal: z.json().optional(),
    result: z.json().optional(),
    minimumPosition: z.number().int().positive().optional()
});
const pageLimit = z.number().int().min(1).max(128);
const revisionString = z.string().regex(/^[1-9]\d*$/u);
const cursorShape = z.strictObject({ position: revisionString, through: revisionString });

function encode(value) { return Buffer.from(value).toString('base64'); }
function decode(value) { return Buffer.from(value, 'base64').toString(); }
function readValue(row) { return JSON.parse(decode(row.value)); }
function put(key, value) { return { request_put: { key: encode(key), value: encode(JSON.stringify(value)) } }; }
function remove(key) { return { request_delete_range: { key: encode(key) } }; }
function missing(key) { return { key: encode(key), target: 'VERSION', result: 'EQUAL', version: '0' }; }
function compare(key, revision) { return { key: encode(key), target: 'MOD', result: 'EQUAL', mod_revision: revision }; }
function jobId(targetId, commandId) { return jsonDigest([id.parse(targetId), id.parse(commandId)]); }

async function get(call, key) {
    const response = await call('/v3/kv/range', { key: encode(key) });
    const row = response.kvs?.[0];
    return row ? { ...readValue(row), version: row.mod_revision } : null;
}

async function write(call, check, operations) {
    const response = await call('/v3/kv/txn', { compare: [check], success: operations, failure: [] });
    if (response.succeeded === false) { return null; }
    if (response.succeeded !== true || !/^\d+$/u.test(response.header?.revision)) {
        throw new Error('Invalid etcd historical job transaction response');
    }
    return response.header.revision;
}

async function createJob(call, keys, request, route) {
    const { targetId, commandId } = request;
    const key = keys.job(targetId, commandId);
    const fingerprint = jsonDigest(request);
    const job = { request, route: routeName.parse(route), fingerprint, status: 'pending' };
    const marker = keys.pending(route, targetId, commandId);
    const version = await write(call, missing(key), [put(key, job), put(marker, { targetId, commandId })]);
    if (version) { return { ...job, version }; }
    const previous = await get(call, key);
    if (previous?.fingerprint !== fingerprint) {
        throw commandError('HISTORICAL_ID_REUSED', 'Historical request ID was already used for different content');
    }
    return previous;
}

async function updateJob(call, keys, job, patch) {
    const { targetId, commandId } = job.request;
    const key = keys.job(targetId, commandId);
    const current = await get(call, key);
    if (!current) { throw commandError('HISTORICAL_JOB_UNKNOWN', 'Historical work has no durable request'); }
    if (current.version !== job.version || current.status !== 'pending') { return current; }
    const { version, ...value } = current;
    const next = { ...value, ...updateShape.parse(patch) };
    const operations = [put(key, next)];
    if (next.status !== 'pending') { operations.push(remove(keys.pending(current.route, targetId, commandId))); }
    const committed = await write(call, compare(key, version), operations);
    return committed ? { ...next, version: committed } : get(call, key);
}

async function pendingPage(call, keys, route, { after, limit = 64 }) {
    const prefix = keys.pendingPrefix(routeName.parse(route));
    const cursor = after ? cursorShape.parse(after) : null;
    const end = `${prefix.slice(0, -1)}0`;
    const response = await call('/v3/kv/range', {
        key: encode(prefix), range_end: encode(end), limit: String(pageLimit.parse(limit)), sort_order: 'ASCEND', sort_target: 'CREATE',
        ...(cursor && { min_create_revision: String(BigInt(cursor.position) + 1n), max_create_revision: cursor.through })
    });
    const rows = response.kvs ?? [];
    const items = await Promise.all(rows.map(row => {
        const { targetId, commandId } = readValue(row);
        return get(call, keys.job(targetId, commandId));
    }));
    const last = rows.at(-1);
    return {
        items: items.filter(job => { return job?.status === 'pending'; }),
        after: response.more && last
            ? cursorShape.parse({ position: last.create_revision, through: cursor?.through ?? response.header.revision })
            : null
    };
}

/**
 * One store per edge or central worker scope, using linearizable etcd reads.
 * The pending index and durable job change together. After a restart, scan
 * pages in admission order through the returned cursor. A sweep excludes
 * requests admitted after its first page so workers routinely revisit failures.
 */
export default function historicalJobs(call, { prefix = '/scada/segment-history-jobs' } = {}) {
    if (typeof prefix !== 'string' || !prefix.startsWith('/') || prefix.endsWith('/')) {
        throw new TypeError('Invalid historical job store prefix');
    }
    function pendingPrefix(route) { return `${prefix}/pending/${route}/`; }
    const keys = {
        job(targetId, commandId) { return `${prefix}/jobs/${jobId(targetId, commandId)}`; },
        pending(route, targetId, commandId) { return `${pendingPrefix(route)}${jobId(targetId, commandId)}`; },
        pendingPrefix
    };
    return {
        read(targetId, commandId) { return get(call, keys.job(targetId, commandId)); },
        register(request, route) { return createJob(call, keys, request, route); },
        update(job, patch) { return updateJob(call, keys, job, patch); },
        pending(route, options = {}) { return pendingPage(call, keys, route, options); }
    };
}
