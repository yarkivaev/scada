import { z } from 'zod';
import { jsonDigest } from '../../infrastructure/replication/canonicalJSON.js';
import segmentCommand, { commandError } from './segmentCommand.js';

const id = z.string().min(1).max(240);
const position = z.number().int().nonnegative();
const interval = z.strictObject({ start: z.number().int(), end: z.number().int() }).refine(({ start, end }) => {
    return start < end;
});
const coverage = z.array(interval);
const historicalRequest = z.strictObject({
    targetId: id,
    commandId: id,
    range: interval,
    requiredContext: interval,
    requiredPosition: position,
    rulesVersion: id,
    input: z.union([z.strictObject({ payload: z.json() }), z.strictObject({ reference: id })])
}).refine(({ range, requiredContext }) => {
    return range.start >= requiredContext.start && range.end <= requiredContext.end;
});

export function parseHistoricalRequest(value) {
    return historicalRequest.parse(value);
}

function missingContext(required, covered) {
    const sorted = coverage.parse(covered).sort((a, b) => { return a.start - b.start; });
    const missing = [];
    let cursor = required.start;
    for (const { start, end } of sorted) {
        if (start >= required.end) { break; }
        if (start > cursor) { missing.push({ start: cursor, end: start }); }
        cursor = Math.max(cursor, end);
    }
    if (cursor < required.end) { missing.push({ start: cursor, end: required.end }); }
    return missing;
}

async function readJob(jobs, { targetId, commandId }) {
    const job = await jobs.read(id.parse(targetId), id.parse(commandId));
    if (!job) { throw commandError('HISTORICAL_JOB_UNKNOWN', 'Historical work has no durable request'); }
    return job;
}

/**
 * Route after checking coverage of all required edge inputs. Register persists
 * the first route decision before returning and deduplicates the same input by
 * target and command IDs. The send port resolves after central durably admits
 * the request. The edge worker reads pending jobs after a restart.
 */
export function edgeHistoricalWork({ jobs, send }) {
    return {
        route(value, edgeCoverage) {
            const request = parseHistoricalRequest(value);
            const route = missingContext(request.requiredContext, edgeCoverage).length ? 'central' : 'local';
            return jobs.register(request, route);
        },
        async deliver(reference, { signal } = {}) {
            const job = await readJob(jobs, reference);
            if (job.route !== 'central' || job.status !== 'pending') { return job; }
            signal?.throwIfAborted();
            await send(job.request, { signal });
            signal?.throwIfAborted();
            return jobs.update(job, { status: 'delivered' });
        }
    };
}

function waiting(job) {
    return job.status === 'pending' ? { ...job, status: 'waiting-for-replica' } : job;
}

function saveEvaluation(jobs, job, changes, revision) {
    if (changes === null) { return jobs.update(job, { status: 'unchanged' }); }
    const { request } = job;
    const sources = [...(changes.sourceRevisions ?? [])].sort((a, b) => { return a.targetId.localeCompare(b.targetId); });
    const commandId = `history:${jsonDigest([request.targetId, request.commandId, revision, sources])}`;
    const proposal = segmentCommand({ ...changes, targetId: request.targetId, commandId, expectedRevision: revision });
    return jobs.update(job, { proposal });
}

async function prepareProposal(job, { jobs, readContext, calculate }, signal) {
    const { request } = job;
    signal?.throwIfAborted();
    const context = await readContext(request, { signal });
    signal?.throwIfAborted();
    const revision = position.parse(context.position);
    if (revision < Math.max(request.requiredPosition, job.minimumPosition ?? 0)) { return waiting(job); }
    const missing = missingContext(request.requiredContext, context.coverage);
    if (missing.length) { return jobs.update(job, { status: 'insufficient-data', result: { missing } }); }
    const changes = await calculate(request, context, { signal });
    signal?.throwIfAborted();
    return saveEvaluation(jobs, job, changes, revision);
}

async function commitProposal(job, { jobs, submitProposal }, signal) {
    let result;
    try {
        signal?.throwIfAborted();
        result = await submitProposal(job.proposal, { signal });
    } catch (error) {
        signal?.throwIfAborted();
        if (!['STALE_TARGET', 'STALE_ENTITY', 'STALE_DEPENDENCY'].includes(error?.code)) { throw error; }
        const updated = await jobs.update(job, { proposal: null,
            ...(error.code !== 'STALE_DEPENDENCY' && { minimumPosition: job.proposal.expectedRevision + 1 }) });
        return waiting(updated);
    }
    signal?.throwIfAborted();
    return jobs.update(job, { status: 'committed', result });
}

/**
 * Central stores requests and proposals; the submitProposal transport sends
 * commands to the edge authority. The readContext port returns one coherent
 * replica snapshot. Its coverage reports all mandatory archived inputs and
 * definitively missing intervals at that position.
 * Calculate returns null for a complete evaluation that needs no changes.
 *
 * Job ports atomically register by request key and compare-and-set updates
 * using the job returned by register/read. A lost compare returns the newer
 * job. This keeps one outstanding proposal even across worker races, outages
 * and restarts. Retrying it after an unknown commit outcome reuses its ID.
 */
export function centralHistoricalWork(ports) {
    const { jobs } = ports;
    return {
        admit(value) {
            return jobs.register(parseHistoricalRequest(value), 'central');
        },
        async run(reference, { signal } = {}) {
            let job = await readJob(jobs, reference);
            if (job.status !== 'pending') { return job; }
            if (!job.proposal) { job = await prepareProposal(job, ports, signal); }
            if (job.status !== 'pending' || !job.proposal) { return job; }
            return commitProposal(job, ports, signal);
        }
    };
}
