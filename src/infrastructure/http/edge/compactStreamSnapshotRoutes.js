import { errorResponse, jsonResponse, route } from '@yarkivaev/simple-server';
import { hasAccess, sendForbidden } from './stateAccess.js';
import { readCheckpointBody } from './workerCheckpointRoutes.js';

const conflicts = new Set(['CONFLICT', 'STALE_TARGET', 'STALE_ENTITY', 'STALE_OWNERSHIP', 'WRITER_REQUIRED',
    'MARKUP_LEADER_REQUIRED', 'INVALID_STREAM_RECOVERY_TRANSITION', 'COMMAND_ID_REUSED']);
const invalid = new Set(['BAD_REQUEST', 'INVALID_STREAM_RECOVERY', 'EMPTY_COMMAND', 'COMMAND_CAPACITY', 'DUPLICATE_CHANGE']);

export default function compactStreamSnapshotRoutes({ store, token }) {
    if (typeof token !== 'string' || !token || /\s/u.test(token)
        || typeof store?.load !== 'function' || typeof store.commit !== 'function') {
        throw new TypeError('Compact recovery routes require a scoped store and a token');
    }
    return ['load', 'commit'].map(action => {
        return route('POST', `/v1/stream-recovery/${action}`, async (request, response) => {
            if (!hasAccess(request, token)) { sendForbidden(response); return; }
            try {
                const { identity, command } = await readCheckpointBody(request, 136 * 1024) ?? {};
                jsonResponse(await store[action](identity, command)).send(response);
            } catch (error) {
                const code = error?.code;
                if (conflicts.has(code)) { errorResponse(code, 'Canonical recovery or ownership changed', 409).send(response); }
                else if (code === 'BODY_TOO_LARGE') { errorResponse(code, 'Recovery command exceeded its byte limit', 413).send(response); }
                else if (invalid.has(code) || error?.name === 'ZodError') {
                    errorResponse(code ?? 'BAD_REQUEST', 'Invalid compact Stream recovery request', 400).send(response);
                } else { errorResponse('STREAM_RECOVERY_UNAVAILABLE', 'Compact recovery unavailable', 503).send(response); }
            }
        });
    });
}
