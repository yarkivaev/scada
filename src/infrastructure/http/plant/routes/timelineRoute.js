import { readPhaseReference } from '../../../../domain/segment/phaseReference.js';
import machineInPlant from '../../../../application/machineInPlant.js';
import allowedSegmentTags from '../allowedSegmentTags.js';
import { segmentItems } from '../json/segmentJson.js';
import timelineOperator from '../timelineOperator.js';
import sendCanonical, { sendCanonicalError } from './canonicalTimelineUpdate.js';
import { errorResponse, jsonResponse, readBody, route, sendRouteError } from '@yarkivaev/simple-server';

function listOptions(query) {
    const options = {};
    if (query.from) {
        options.from = query.from;
    }
    if (query.to) {
        options.to = query.to;
    }
    if (query.kinds) {
        options.kinds = query.kinds.split(',').filter((kind) => {
            return kind.length > 0;
        });
    }
    return options;
}

async function handleOperatorWrite(gate, parsed, write) {
    const audit = await gate.resolve(parsed);
    await write(audit);
}

function proposedRows(row, parsed) {
    if (!Array.isArray(parsed.splits)) {
        return [row];
    }
    return parsed.splits.map((piece) => {
        const tags = piece.tag ? [piece.tag] : [];
        return { ...row, start: piece.start, start_time: piece.start, tags };
    });
}

function tagsAt(parsed, index) {
    if (!Array.isArray(parsed.splits)) {
        return parsed.tags;
    }
    const tag = parsed.splits[index] && parsed.splits[index].tag;
    return tag ? [tag] : [];
}

function blockedTag(standing, painted, parsed) {
    return painted.some((gated, index) => {
        return !allowedSegmentTags(gated.options, standing, tagsAt(parsed, index));
    });
}

async function rejectTagsForRow(row, parsed, machineId, res, decorate) {
    const painted = await decorate(machineId, proposedRows(row, parsed));
    if (!blockedTag(row.tags, painted, parsed)) {
        return false;
    }
    errorResponse('BAD_REQUEST', `Tag is not in segment options for ${machineId}`, 400).send(res);
    return true;
}

async function rejectUnknownTags(timeline, parsed, machineId, res, decorate) {
    if (typeof timeline.rowAt !== 'function') {
        return false;
    }
    const row = await timeline.rowAt(new Date(parsed.start),parsed.reference);
    if (!row) {
        return false;
    }
    return rejectTagsForRow(row, parsed, machineId, res, decorate);
}

async function handleSegmentWrite(timeline, parsed, context) {
    if (timeline.canonical || timeline.requireIdentity || Object.hasOwn(parsed, 'segmentId')) {
        const { gate, res, machineId, decorate } = context;
        await sendCanonical(timeline.canonical ?? timeline.identified, parsed, { gate, res, rejectTags(row) {
            return rejectTagsForRow(row, parsed, machineId, res, decorate);
        } });
        return;
    }
    const { machineId, gate, res, decorate } = context;
    const reference = readPhaseReference(parsed.phase);
    if (await rejectUnknownTags(timeline, {...parsed,reference}, machineId, res, decorate)) { return; }
    await handleOperatorWrite(gate, parsed, async (audit) => {
        if (Array.isArray(parsed.splits)) {
            await timeline.respond(new Date(parsed.start).toISOString(), parsed, audit);
            return;
        }
        await timeline.retag(new Date(parsed.start), parsed.tags, parsed.properties, audit, reference);
    });
    jsonResponse({ status: 'updated' }).send(res);
}

async function respondToRequest(gate, timeline, requestId, req, res) {
    const raw = await readBody(req);
    const parsed = JSON.parse(raw);
    let response;
    await handleOperatorWrite(gate, parsed, async (audit) => {
        response = await timeline.respond(requestId, parsed, audit);
    });
    if (!response) {
        errorResponse('NOT_FOUND', `Request '${requestId}' not found`, 404).send(res);
        return;
    }
    jsonResponse({ id: requestId, status: 'resolved' }).send(res);
}

/**
 * Timeline REST routes for segments and label requests.
 *
 * @param {string} basePath - base URL path
 * @param {object} plant - plant domain object
 * @param {object} [operatorOptions] - provider, requireOperator, defaultUser
 * @param {function} decorate - (machineId, rows) => rows, applied before JSON and PATCH gate
 * @returns {array} route objects
 *
 * @example
 *   timelineRoute('/api/v1', plant, { provider, requireOperator: true, defaultUser: 'example-workstation' });
 */
export default function timelineRoute(basePath, plant, operatorOptions, decorate, currentPhase) {
    const gate = timelineOperator(operatorOptions);
    return [
        route('GET', `${basePath}/machines/:machineId/segments`, async (req, res, params, query) => {
            const result = machineInPlant(plant, params.machineId);
            if (!result) {
                jsonResponse({ items: [] }).send(res);
                return;
            }
            const options = listOptions(query);
            if (query.phaseIndex && result.machine.timeline.phaseIndex) {
                const identities = await result.machine.timeline.phaseIndex(options, query.phaseIndex === 'pending');
                jsonResponse({ identities }).send(res);
                return;
            }
            const rows = await decorate(params.machineId, await result.machine.timeline.list(options), options);
            jsonResponse({ items: segmentItems(currentPhase ? currentPhase(params.machineId, rows) : rows) }).send(res);
        }),
        route('PATCH', `${basePath}/machines/:machineId/segments`, async (req, res, params) => {
            const result = machineInPlant(plant, params.machineId);
            if (!result) {
                errorResponse('NOT_FOUND', `Machine '${params.machineId}' not found`, 404).send(res);
                return;
            }
            try {
                const raw = await readBody(req);
                const parsed = JSON.parse(raw);
                await handleSegmentWrite(result.machine.timeline, parsed, { machineId: params.machineId, gate, res, decorate });
            } catch (err) {
                if (gate.sendError(res, err) || sendCanonicalError(res, err)) {
                    return;
                }
                sendRouteError(res, err);
            }
        }),
        route('GET', `${basePath}/machines/:machineId/requests`, async (req, res, params) => {
            const result = machineInPlant(plant, params.machineId);
            if (!result) {
                jsonResponse({ items: [] }).send(res);
                return;
            }
            const rows = await decorate(params.machineId, await result.machine.timeline.pending());
            const items = rows.map(({ id, name, start_time: startTime, end_time: endTime, duration, options, segmentId, revision, targetRevision }) => {
                return {
                    id,
                    segment: {
                        ...(segmentId && { segmentId, revision, targetRevision }),
                        name,
                        start: startTime.toISOString(),
                        end: endTime.toISOString(),
                        duration
                    },
                    options
                };
            });
            jsonResponse({ items }).send(res);
        }),
        route('POST', `${basePath}/machines/:machineId/requests/:requestId/respond`, async (req, res, params) => {
            const result = machineInPlant(plant, params.machineId);
            if (!result) {
                errorResponse('NOT_FOUND', `Machine '${params.machineId}' not found`, 404).send(res);
                return;
            }
            try {
                if (result.machine.timeline.canonical || result.machine.timeline.requireIdentity) {
                    errorResponse('BAD_REQUEST', 'Use the segment ID to update a canonical segment', 400).send(res);
                    return;
                }
                await respondToRequest(gate, result.machine.timeline, params.requestId, req, res);
            } catch (err) {
                if (gate.sendError(res, err)) {
                    return;
                }
                sendRouteError(res, err);
            }
        })
    ];
}
