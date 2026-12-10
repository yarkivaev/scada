import amqpSource from '../../streams/amqpSource.js';
import segmentDelivery from '../segmentDelivery.js';
import { commandError } from '../../../application/segmentState/segmentCommand.js';

const terminal = new Set(['ARCHIVE_TARGET_NOT_ASSIGNED', 'ARCHIVE_EVENT_CONFLICT']);

export function archiveCollector(targetIds, archive, quarantine) {
    if (!Array.isArray(targetIds) || !targetIds.length || targetIds.some(id => { return typeof id !== 'string' || !id; })) {
        throw new TypeError('Canonical archive queue requires assigned targets');
    }
    const assigned = new Set(targetIds);
    function consume(event) {
        if (!assigned.has(event?.targetId)) {
            throw commandError('ARCHIVE_TARGET_NOT_ASSIGNED', 'The archive queue does not own the target');
        }
        return archive.receive(event);
    }
    return {
        accept(delivery) { return segmentDelivery(delivery.content.toString(), consume, quarantine, terminal); }
    };
}

export default function segmentArchiveAmqp({ url, queue, targetIds, archive, quarantine, options }) {
    if (typeof quarantine !== 'function') { throw new TypeError('Canonical archive receiver requires durable rejection'); }
    return amqpSource(url, queue, archiveCollector(targetIds, archive, quarantine), {
        prefetch: 4, maxMessageBytes: 512 * 1024, ...options, predeclared: true, ackMode: 'auto', preserveOnCapacity: true
    });
}
