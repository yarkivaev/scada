import { jsonDigest } from '../../infrastructure/replication/canonicalJSON.js';
import segmentChanges from './segmentChanges.js';
import segmentCommand, { commandError } from './segmentCommand.js';

function committed(receipt, fingerprint) {
    if (receipt.fingerprint !== fingerprint) {
        throw commandError('COMMAND_ID_REUSED', 'Command ID was already used for different content');
    }
    return receipt.result;
}

function nextCommit(command, view) {
    const { targetId, commandId, expectedRevision, checkpoint } = command;
    if (expectedRevision !== view.head.revision) {
        throw commandError('STALE_TARGET', 'Target changed after the command was calculated');
    }
    if (view.dependencies.some(({ expected, position }) => { return expected !== position; })) {
        throw commandError('STALE_DEPENDENCY', 'An input target changed after the command was calculated');
    }
    const { segments, markup, segmentIds } = segmentChanges(command, view);
    const position = expectedRevision + 1;
    const head = { revision: position, checkpoint: checkpoint === undefined ? view.head.checkpoint : checkpoint };
    const result = { position, segmentIds, annotationIds: markup.map(row => { return row.annotationId; }) };
    return { head, result, event: { position, targetId, commandId, segments, markup } };
}

export default function segmentAuthority(store) {
    return {
        readTarget: store.readTarget,
        readSegment: store.readSegment,
        readChange: store.readChange,
        readReceipt: store.readReceipt,
        async commit(value, tokens = {}) {
            const command = segmentCommand(value);
            const { targetId, commandId } = command;
            const fingerprint = jsonDigest(command);
            if (command.markup.length && !tokens.markup) {
                throw commandError('MARKUP_LEADER_REQUIRED', 'The edge markup leader must authorize this command');
            }
            const view = await store.readForCommit(command);
            if (view.receipt) { return committed(view.receipt, fingerprint); }
            const { head, result, event } = nextCommit(command, view);
            if (await store.commit({ command, tokens, view, head, event, receipt: { fingerprint, result } })) { return result; }
            const receipt = await store.readReceipt(targetId, commandId);
            if (receipt) { return committed(receipt, fingerprint); }
            throw commandError('CONFLICT', 'Target revision or leadership changed before commit');
        }
    };
}
