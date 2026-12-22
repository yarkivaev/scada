import pubsub from '../../domain/shared/pubsub.js';
import timeline from '../../domain/timeline/timeline.js';
import { commandError } from './segmentCommand.js';

function legacyWrite() {
    return Promise.reject(commandError('CANONICAL_ID_REQUIRED', 'This timeline must be updated using a canonical segment ID'));
}

/** Select one adopted timeline at its regular application entry point. */
export default function canonicalTimelinePort(port) {
    if (['list', 'pending', 'rowById', 'update'].some(name => { return typeof port[name] !== 'function'; })) {
        throw new TypeError('An adopted timeline requires canonical read and write ports');
    }
    const bus = port.bus ?? pubsub();
    const reads = timeline({
        list(range) { return port.list(range); },
        latest(kinds) { return port.latest?.(kinds) ?? []; },
        pending() { return port.pending(); },
        rowAt(start, reference) { return port.rowAt?.(start, reference) ?? null; }
    }, bus);
    return {
        ...reads,
        bus,
        canonical: port,
        retag: legacyWrite,
        respond: legacyWrite
    };
}
