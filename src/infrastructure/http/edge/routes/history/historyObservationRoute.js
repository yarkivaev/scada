import { errorResponse, jsonResponse, route } from '@yarkivaev/simple-server';

const machineId = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,79}$/u;
const maxMachines = 30;

/** Optional endpoint exposes timestamps only, scoped to explicitly configured local machines. */
export default function historyObservationRoute(history, allowed) {
    if (allowed === undefined) { return []; }
    if (!Array.isArray(allowed) || allowed.length > maxMachines || !allowed.every((id) => {
        return typeof id === 'string' && machineId.test(id);
    }) || typeof history?.latestObservation !== 'function') {
        throw new TypeError('Invalid history observation configuration');
    }
    const machines = new Set(allowed);
    return [route('GET', '/v1/history/last-observations', async (req, res, params, query) => {
        const requested = typeof query.machines === 'string' && query.machines.length <= maxMachines * 81 ?
            query.machines.split(',') : [];
        if (!requested.length || new Set(requested).size !== requested.length ||
            !requested.every((machine) => { return machines.has(machine); })) {
            errorResponse('BAD_REQUEST', 'Invalid history observation scope', 400).send(res);
            return;
        }
        try {
            const observations = await Promise.all(requested.map(async (machine) => {
                return { machine, timestampMs: await history.latestObservation(machine) };
            }));
            jsonResponse({ observations }).send(res);
        } catch {
            errorResponse('UNAVAILABLE', 'History observation unavailable', 503).send(res);
        }
    })];
}
