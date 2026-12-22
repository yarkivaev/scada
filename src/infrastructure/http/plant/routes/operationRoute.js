import machineInPlant from '../../../../application/machineInPlant.js';
import operationJson from '../json/operationJson.js';
import timelineOperator from '../timelineOperator.js';
import operationWrites from './operationWrites.js';
import httpOperations from '../../../messaging/ownership/httpOperations.js';
import { errorResponse, jsonResponse, route, sendRouteError } from '@yarkivaev/simple-server';

import { operationRange } from './machineOperationList.js';

function resolveKinds(query) {
    if (query.kinds) {
        return query.kinds.split(',').map((token) => {
            return token.trim();
        }).filter((token) => {
            return token.length > 0;
        });
    }
    if (query.kind) {
        return [query.kind];
    }
    return undefined;
}

function edgePort(owners, machineId) {
    if (!owners || typeof owners.resolve !== 'function') {
        return undefined;
    }
    const owner = owners.resolve(machineId);
    if (!owner || owner.kind !== 'edge') {
        return undefined;
    }
    return httpOperations(owner, machineId);
}

async function listLocal(plant, machineId, query) {
    const rows = await plant.operations.listForMachine(
        machineId,
        resolveKinds(query),
        operationRange(query)
    );
    return { items: rows.map(operationJson) };
}

/**
 * Operations REST routes for machine-scoped reads and writes.
 *
 * Writes resolve operator via timelineOperator and stamp payload.operator.
 * Edge-owned machines proxy list/create/update/delete to the owning plant API
 * (no local upsert or decision insert). Optional owners registry mirrors timeline.
 *
 * @param {string} basePath - base URL path
 * @param {object} plant - plant domain object
 * @param {object} [operatorOptions] - timelineOperator options
 * @param {object} [decisions] - userDecisions port with insert
 * @param {object} [owners] - machineOwners registry
 * @returns {array} route objects
 *
 * @example
 *   operationRoute('/api/v1', plant, timelineOperatorOpts, decisions, owners);
 */
export default function operationRoute(basePath, plant, operatorOptions, decisions, owners) {
    const writes = operationWrites({
        plant,
        gate: timelineOperator(operatorOptions),
        decisions,
        owners
    });
    return [
        route('GET', `${basePath}/machines/:machineId/operations`, async (req, res, params, query) => {
            const result = machineInPlant(plant, params.machineId);
            if (!result || !plant.operations) {
                jsonResponse({ items: [] }).send(res);
                return;
            }
            let port;
            try {
                port = edgePort(owners, params.machineId);
                const listed = port
                    ? await port.list(query)
                    : await listLocal(plant, params.machineId, query);
                const items = Array.isArray(listed && listed.items) ? listed.items : [];
                jsonResponse({ items }).send(res);
            } catch (err) {
                // The upstream message may contain response bodies or request parameters.
                if (port && err?.routeStatus === 503 && err.routeCode === 'SERVICE_UNAVAILABLE') {
                    errorResponse(err.routeCode, 'Operation owner unavailable', 503).send(res);
                } else if (port && err?.routeStatus === 502 && err.routeCode === 'BAD_GATEWAY') {
                    errorResponse(err.routeCode, 'Operation owner request failed', 502).send(res);
                } else {
                    sendRouteError(res, err);
                }
            }
        }),
        route('POST', `${basePath}/machines/:machineId/operations`, async (req, res, params) => {
            await writes.writeCreate(params.machineId, req, res);
        }),
        route('POST', `${basePath}/machines/:machineId/operations/batch`, async (req, res, params) => {
            await writes.writeCreateMany(params.machineId, req, res);
        }),
        route('PUT', `${basePath}/machines/:machineId/operations/:key`, async (req, res, params) => {
            await writes.writeUpdate(params.machineId, decodeURIComponent(params.key), req, res);
        }),
        route('DELETE', `${basePath}/machines/:machineId/operations/:key`, async (req, res, params) => {
            await writes.writeDelete(params.machineId, decodeURIComponent(params.key), req, res);
        })
    ];
}
