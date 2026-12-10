import amqpSource from '../../streams/amqpSource.js';
import { commandError } from '../../../application/segmentState/segmentCommand.js';

export function archiveCollector(targetIds, archive) {
    if (!Array.isArray(targetIds) || !targetIds.length || targetIds.some(id => { return typeof id !== 'string' || !id; })) {
        throw new TypeError('Canonical archive queue requires assigned targets');
    }
    const assigned = new Set(targetIds);
    return {
        async accept(delivery) {
            const event = JSON.parse(delivery.content.toString());
            if (!assigned.has(event?.targetId)) {
                throw commandError('ARCHIVE_TARGET_NOT_ASSIGNED', 'The archive queue does not own the target');
            }
            return await archive.receive(event);
        }
    };
}

export default function segmentArchiveAmqp({ url, queue, targetIds, archive, options }) {
    return amqpSource(url, queue, archiveCollector(targetIds, archive), {
        prefetch: 4, maxMessageBytes: 512 * 1024, ...options, predeclared: true, ackMode: 'auto', preserveOnCapacity: true
    });
}
