import { errorResponse, jsonResponse, route } from '@yarkivaev/simple-server';
import { parseHistoricalRequest } from '../../../application/segmentState/historicalWork.js';
import segmentCommand, { commandError } from '../../../application/segmentState/segmentCommand.js';
import { hasAccess, sendForbidden } from './stateAccess.js';

const admissionPath = '/v1/segment-state/history/admit';
const proposalPath = '/v1/segment-state/history/proposal';
const bodyLimit = 256 * 1024;
const conflicts = new Set(['STALE_TARGET', 'STALE_ENTITY', 'STALE_DEPENDENCY', 'HISTORICAL_ID_REUSED', 'COMMAND_ID_REUSED']);
const admitted = new Set(['pending', 'committed', 'insufficient-data', 'unchanged']);

function validToken(token) {
    return typeof token === 'string' && token.length > 0 && !/\s/u.test(token);
}

function validId(value) {
    return typeof value === 'string' && value.trim().length > 0 && value.length <= 240;
}

function scope(token, targetIds) {
    if (!validToken(token) || !Array.isArray(targetIds) || !targetIds.length || !targetIds.every(validId)) {
        throw new TypeError('Historical service routes require a bearer token and assigned target IDs');
    }
    return new Set(targetIds);
}

function identity({ targetId, commandId }) {
    return { targetId, commandId };
}

function sameIdentity(value, request) {
    return value?.targetId === request.targetId && value?.commandId === request.commandId;
}

function validReceipt(value, command) {
    return Number.isSafeInteger(value?.position) && value.position === command.expectedRevision + 1
        && Array.isArray(value.segmentIds) && value.segmentIds.every(validId)
        && Array.isArray(value.annotationIds) && value.annotationIds.every(validId);
}

async function boundedBody(request) {
    let size = 0;
    const chunks = [];
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > bodyLimit) {
            request.resume();
            throw commandError('BODY_TOO_LARGE', 'Historical request exceeded its body limit');
        }
        chunks.push(chunk);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function readInput(request, response, parse) {
    try {
        return parse(await boundedBody(request));
    } catch (error) {
        if (error?.code === 'BODY_TOO_LARGE') {
            errorResponse('BODY_TOO_LARGE', 'Historical request exceeded its body limit', 413).send(response);
        } else {
            errorResponse('BAD_REQUEST', 'Invalid historical request', 400).send(response);
        }
        return null;
    }
}

function sendExecutionError(response, input, error) {
    if (conflicts.has(error?.code)) {
        jsonResponse({ ...identity(input), error: { code: error.code, message: 'Historical request conflicts with stored state' } }, 409).send(response);
        return;
    }
    errorResponse('HISTORICAL_UNAVAILABLE', 'Historical service unavailable', 503).send(response);
}

function serviceRoute(path, { token, targetIds, parse, execute }) {
    const assigned = scope(token, targetIds);
    return [route('POST', path, async (request, response) => {
        if (!hasAccess(request, token)) { sendForbidden(response); return; }
        const input = await readInput(request, response, parse);
        if (!input) { return; }
        if (!assigned.has(input.targetId)) { sendForbidden(response); return; }
        try {
            jsonResponse(await execute(input)).send(response);
        } catch (error) { sendExecutionError(response, input, error); }
    })];
}

/** Mount only on central. Work admission must persist the request before returning its job. */
export function historicalAdmissionRoutes({ token, targetIds, work }) {
    if (typeof work?.admit !== 'function') { throw new TypeError('Historical admission requires a durable work port'); }
    return serviceRoute(admissionPath, { token, targetIds, parse: parseHistoricalRequest, async execute(input) {
        const job = await work.admit(input);
        if (!sameIdentity(job?.request, input) || job.route !== 'central' || !admitted.has(job.status)) {
            throw new Error('Historical work port returned no matching durable admission');
        }
        return { status: 'admitted', ...identity(input) };
    } });
}

/** Mount only on the assigned edge. The callback supplies the current authority fence. */
export function historicalProposalRoutes({ token, targetIds, submitProposal }) {
    if (typeof submitProposal !== 'function') { throw new TypeError('Historical proposals require an authority callback'); }
    return serviceRoute(proposalPath, { token, targetIds, parse: segmentCommand, async execute(input) {
        const receipt = await submitProposal(input);
        if (!validReceipt(receipt, input)) { throw new Error('Historical writer returned no matching commit receipt'); }
        return { status: 'committed', ...identity(input), receipt };
    } });
}

function connection(baseUrl, token, timeoutMs, fetchImpl) {
    const url = new URL(baseUrl);
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.search || url.hash
        || !validToken(token) || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 2147483647
        || typeof fetchImpl !== 'function') {
        throw new TypeError('Invalid historical service connection');
    }
    return url.href.replace(/\/$/u, '');
}

function unavailable() {
    return commandError('HISTORICAL_UNAVAILABLE', 'No verified historical service response');
}

async function exchange(path, input, signal, { base, token, timeoutMs, fetchImpl }) {
    const timeout = AbortSignal.timeout(timeoutMs);
    const requestSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    try {
        requestSignal.throwIfAborted();
        const response = await fetchImpl(`${base}${path}`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
            body: JSON.stringify(input),
            signal: requestSignal,
            redirect: 'error'
        });
        const value = await response.json();
        requestSignal.throwIfAborted();
        return { status: response.status, value };
    } catch {
        signal?.throwIfAborted();
        if (timeout.aborted) { throw commandError('TIMEOUT', 'Historical request timed out with an uncertain outcome'); }
        throw unavailable();
    }
}

function checkedResponse({ status, value }, input, expected) {
    if (sameIdentity(value, input)) {
        if (status === 200 && value.status === expected) { return value; }
        if (status === 409 && conflicts.has(value.error?.code)) {
            throw commandError(value.error.code, 'Historical request conflicts with stored state');
        }
    }
    throw unavailable();
}

/** These callbacks never treat acceptance without the matching durable marker as success. */
export function historicalHttpClient({ baseUrl, token, timeoutMs = 8000, fetch: fetchImpl = globalThis.fetch }) {
    const base = connection(baseUrl, token, timeoutMs, fetchImpl);
    const options = { base, token, timeoutMs, fetchImpl };
    return {
        async send(request, { signal } = {}) {
            return checkedResponse(await exchange(admissionPath, request, signal, options), request, 'admitted');
        },
        async submitProposal(command, { signal } = {}) {
            const result = checkedResponse(await exchange(proposalPath, command, signal, options), command, 'committed');
            if (!validReceipt(result.receipt, command)) { throw unavailable(); }
            return result.receipt;
        }
    };
}
