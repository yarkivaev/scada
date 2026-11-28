import { jsonResponse, route } from '@yarkivaev/simple-server';
import machineInPlant from '../../../../application/machineInPlant.js';

export function operationRange(query) {
    return { ...(query.from && { from: new Date(query.from) }), ...(query.to && { to: new Date(query.to) }) };
}

/** Read a fixed operation kind through its application projection. */
export default function machineOperationList(path, plant, { kind, project }) {
    return route('GET', path, async (req, res, { machineId }, query) => {
        if (!machineInPlant(plant, machineId) || !plant.operations) {
            jsonResponse({ items: [] }).send(res);
            return;
        }
        const rows = await plant.operations.listForMachine(machineId, kind, operationRange(query));
        jsonResponse({ items: rows.map(project) }).send(res);
    });
}
