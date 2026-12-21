import { approvedRemap, prepareRemap } from './streamRemap.js';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { jsonDigest } from '../../infrastructure/replication/canonicalJSON.js';
import { prepareChange, preparedRequest } from './orderedAdmission.js';
import segmentCommand, { commandError } from './segmentCommand.js';

function replay(store, command, request) {
    const { targetId, commandId } = command;
    const receipt = store.readReceipt(targetId, commandId);
    if (!receipt) { return null; }
    if (receipt.fingerprint !== jsonDigest(command) || (request && !preparedRequest(store, request))) {
        throw commandError('COMMAND_ID_REUSED', 'Different command');
    }
    return receipt.result;
}

async function outcome({ replica, session, targetId, id, initial, deadline }) {
    let result = initial;
    while (result === 'PENDING' && Date.now() < deadline) {
        // Wait for the local consumer before consulting the next receipt.
        // eslint-disable-next-line no-await-in-loop
        await delay(25);
        result = replica.get(targetId, 'result', id)?.result;
    }
    if (result === 'PENDING' || !result) { throw commandError('UNKNOWN_OUTCOME', 'Resolve by command ID'); }
    if (!['ACCEPTED', 'DUPLICATE'].includes(result)) { throw commandError(result, 'Journal did not commit change'); }
    await session.barrier(targetId);
}

// Construct one instance per authenticated role. A worker's assignment must
// come from its authenticated session, never from the current replica owner.
export default function orderedWrite({ replica, session, role, signer, timeout = 10000 }) {
    const type = new Map([['operator', 'edit'], ['migration', 'import'], ['worker', 'propose']]).get(role);
    if (!type) { throw new Error('Invalid writer role'); }
    async function submit(command, { request, owner }, original) {
        const { targetId, commandId } = command;
        if (request && (request.targetId !== targetId || request.commandId !== commandId)) {
            throw commandError('INVALID_REQUEST', 'Request scope mismatch');
        }
        await session.barrier(targetId);
        const previous = replay(replica, command, request);
        if (previous) { return previous; }
        const change = original ? prepareRemap(replica, command, original) : await prepareChange(replica, command, role);
        const id = randomUUID();
        const { result } = await session.submit(signer, { type, targetId, id, change, request, owner });
        await outcome({ replica, session, targetId, id, initial: result, deadline: Date.now() + timeout });
        return replay(replica, command, request);
    }

    async function write(value, { request, owner } = {}) {
        return await submit(segmentCommand(value), { request, owner });
    }
    if (role === 'worker') {
        write.remapStreams = async (certificate, { owner, approvedDigest }) => {
            const fence = structuredClone(owner);
            const { command, previous } = approvedRemap(certificate, fence, approvedDigest);
            return await submit(command, { owner: fence }, previous);
        };
    }
    return write;
}
