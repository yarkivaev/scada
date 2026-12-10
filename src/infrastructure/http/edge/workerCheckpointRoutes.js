import { errorResponse, jsonResponse, route } from '@yarkivaev/simple-server';
import { commandError } from '../../../application/segmentState/segmentCommand.js';
import { parseWorkerCheckpoint } from '../../persistence/etcd/workerCheckpoint.js';
import { hasAccess, sendForbidden } from './stateAccess.js';

const limit = 544 * 1024;
const actions = ['claim', 'load', 'commit', 'renew', 'release'];

function sendError(response, error) {
    switch (error?.code) {
    case 'BAD_REQUEST': errorResponse(error.code, 'Invalid worker checkpoint request', 400).send(response); break;
    case 'BODY_TOO_LARGE': errorResponse(error.code, 'Worker checkpoint request exceeded its byte limit', 413).send(response); break;
    case 'STALE_OWNERSHIP':
    case 'CHECKPOINT_CONFLICT':
        errorResponse(error.code, 'Worker checkpoint conflicts with current state', 409).send(response); break;
    default: errorResponse('CHECKPOINT_UNAVAILABLE', 'Worker checkpoint service unavailable', 503).send(response);
    }
}

async function readBody(request) {
    let size = 0;
    const chunks = [];
    for await (const chunk of request.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > limit) {
            request.resume();
            throw commandError('BODY_TOO_LARGE', 'Worker checkpoint request exceeded its byte limit');
        }
        chunks.push(chunk);
    }
    try {
        return JSON.parse(Buffer.concat(chunks).toString('utf8'));
    } catch {
        throw commandError('BAD_REQUEST', 'Invalid worker checkpoint JSON');
    }
}

function scopedAction(action, { assigned, store, token }) {
    return route('POST', `/v1/edge-checkpoint/${action}`, async (request, response) => {
        if (!hasAccess(request, token)) { sendForbidden(response); return; }
        try {
            const input = parseWorkerCheckpoint(action, await readBody(request));
            if (!assigned.has(input.targetId)) { sendForbidden(response); return; }
            jsonResponse(await store[action](input)).send(response);
        } catch (error) { sendError(response, error); }
    });
}

export default function workerCheckpointRoutes({ store, targetIds, token }) {
    if (typeof token !== 'string' || !token || /\s/u.test(token) || !Array.isArray(targetIds) || !targetIds.length
        || targetIds.some(id => { return typeof id !== 'string' || !id.trim() || id.length > 240; })
        || actions.some(action => { return typeof store?.[action] !== 'function'; })) {
        throw new TypeError('Worker checkpoint routes require an authority, token, and assigned target IDs');
    }
    const assigned = new Set(targetIds);
    return actions.map(action => { return scopedAction(action, { assigned, store, token }); });
}
