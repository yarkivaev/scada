import stompSource from '../../streams/stompSource.js';
import segmentDelivery from '../segmentDelivery.js';
import { commandError } from '../../../application/segmentState/segmentCommand.js';

export const segmentCommandProtocol = 'scada.segment-command.v1';
const terminal = new Set(['INVALID_COMMAND_PROTOCOL', 'COMMAND_TARGET_NOT_ASSIGNED', 'MARKUP_LEADER_REQUIRED',
    'STALE_TARGET', 'STALE_ENTITY', 'STALE_DEPENDENCY', 'INVALID_DEPENDENCIES', 'COMMAND_ID_REUSED', 'INVALID_LINEAGE', 'INVALID_INTERVAL', 'DUPLICATE_CHANGE',
    'COMMAND_CAPACITY', 'EMPTY_COMMAND', 'MIXED_COMMAND', 'INVALID_REVISION', 'SEGMENT_STATE_REPLACED']);

/** The producer supplies a durable command, while the assigned receiver supplies the writer fence. */
export function segmentCommandCollector({ targetId, authority, writerFor, quarantine }) {
    if (typeof targetId !== 'string' || !targetId || typeof writerFor !== 'function') {
        throw new TypeError('Canonical segment command queue requires a target and writer lookup');
    }
    async function consume(frame) {
        const { protocol, command } = frame ?? {};
        if (protocol !== segmentCommandProtocol || !command) {
            throw commandError('INVALID_COMMAND_PROTOCOL', 'Expected a canonical segment command');
        }
        if (command.targetId !== targetId) {
            throw commandError('COMMAND_TARGET_NOT_ASSIGNED', 'The producer queue does not own this target');
        }
        if (command.markup?.length) {
            throw commandError('MARKUP_LEADER_REQUIRED', 'Operator commands use the edge markup leader');
        }
        const writer = await writerFor(targetId);
        if (!writer) { throw commandError('WRITER_REQUIRED', 'No active writer for the target'); }
        return authority.commit(command, { writer });
    }
    return {
        accept({ payload }) { return segmentDelivery(payload, consume, quarantine, terminal); }
    };
}

export default function segmentCommandStomp({ url, destination, targetId, authority, writerFor, quarantine, options }) {
    if (typeof destination !== 'string' || !/^\/amq\/queue\/[^\s]+$/u.test(destination)) {
        throw new TypeError('Canonical command receiver requires a predeclared queue');
    }
    if (typeof quarantine !== 'function') { throw new TypeError('Canonical command receiver requires durable rejection'); }
    return stompSource(url, destination, segmentCommandCollector({ targetId, authority, writerFor, quarantine }), {
        prefetch: 4, maxMessageBytes: 256 * 1024, ...options, serial: true, manualAck: false
    });
}
