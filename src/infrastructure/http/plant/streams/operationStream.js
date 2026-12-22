import operationJson from '../json/operationJson.js';
import { route, sseResponse } from '@yarkivaev/simple-server';

/** Serve operation events with one heartbeat and subscription per connection. */
export function operationEvents(path, plant, clock, { names, project, filter = () => { return true; }, available = () => { return true; } }) {
    return route('GET', path, (req, res, params) => {
        const sse = sseResponse(res, clock);
        sse.heartbeat();
        if (!plant.operations || !available(params)) {
            sse.close();
            return;
        }
        const subscription = plant.operations.stream(({ type, operation }) => {
            if (!operation || !filter(operation, params)) { return; }
            if (Object.hasOwn(names, type)) { sse.emit(names[type], project(operation)); }
        });
        const heartbeat = setInterval(() => { sse.heartbeat(); }, 30000);
        req.on('close', () => {
            clearInterval(heartbeat);
            subscription.cancel();
        });
    });
}

/** Plant-wide create, update, and delete events. */
export default function operationStream(basePath, plant, clock) {
    return [operationEvents(`${basePath}/operations/stream`, plant, clock, {
        names: { created: 'operation_created', updated: 'operation_updated', deleted: 'operation_deleted' }, project: operationJson
    })];
}
