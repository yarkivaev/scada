import { randomUUID, sign, verify } from 'node:crypto';
import { canonicalJSON } from '../../replication/canonicalJSON.js';
import { commandError } from '../../../application/segmentState/segmentCommand.js';

function bytes(value) { return Buffer.from(canonicalJSON(value)); }

export function signedEntry(stream, signer, message) {
    const entry = JSON.parse(JSON.stringify({ ...message, id: message.id ?? randomUUID(), stream }));
    const payload = { version: 1, key: signer.id, entry };
    return { ...payload, signature: sign(null, bytes(payload), signer.privateKey).toString('base64') };
}

export function verifiedEntry(stream, trusted, envelope) {
    const { version, key, entry, signature } = envelope;
    const signer = trusted.get(key);
    if (version !== 1 || entry.stream !== stream || !signer || !signer.targets.includes(entry.targetId) ||
        typeof entry.id !== 'string' || !entry.id.length ||
        !verify(null, bytes({ version, key, entry }), signer.publicKey, Buffer.from(signature, 'base64'))) {
        throw commandError('UNTRUSTED_MESSAGE', 'Invalid journal entry');
    }
    return { entry, role: signer.role };
}

async function deadline(work, timeout) {
    let timer;
    const expired = new Promise((resolve, reject) => {
        timer = setTimeout(() => { reject(commandError('UNKNOWN_OUTCOME', 'Journal confirmation unavailable')); }, timeout);
    });
    try { return await Promise.race([work, expired]); }
    finally { clearTimeout(timer); }
}

function pendingReads(timeout) {
    const pending = new Map();
    function end(id, error, value) {
        const item = pending.get(id);
        if (!item) { return; }
        pending.delete(id);
        clearTimeout(item.timer);
        if (error) { item.reject(error); }
        else { item.resolve(value); }
    }
    return {
        end,
        fail(error) { for (const id of pending.keys()) { end(id, error); } },
        wait(id) {
            if (pending.has(id) || pending.size >= 1024) { throw commandError('BUSY', 'Journal pending limit'); }
            return new Promise((resolve, reject) => {
                const timer = setTimeout(() => {
                    end(id, commandError('UNKNOWN_OUTCOME', 'Journal operation timed out. Resolve by command ID'));
                }, timeout);
                pending.set(id, { resolve, reject, timer });
            });
        }
    };
}

function consume({ channel, trusted, stream, replica, pending, stop, changed }) {
    return function receive(delivery) {
        try {
            if (!delivery) { throw new Error('Subscription cancelled'); }
            const offset = Number(delivery.properties.headers['x-stream-offset']);
            const envelope = JSON.parse(delivery.content.toString());
            const { role, entry } = verifiedEntry(stream, trusted, envelope);
            const before = replica.readTarget(entry.targetId).revision;
            const result = replica.apply(offset, entry, role);
            channel.ack(delivery);
            const after = replica.readTarget(entry.targetId).revision;
            if (after !== before) { changed(entry.targetId, before, after); }
            pending.end(envelope.signature, null, { result, offset });
        } catch (error) { stop(error); }
    };
}

// Owner of this connection must close it and rebuild a session on failure.
// All externally visible reads require a fresh round-trip through the quorum.
export default async function orderedStream({ connection, stream, trusted, replica, reader, changed, failed, timeout = 10000 }) {
    const channel = await connection.createConfirmChannel();
    const pending = pendingReads(timeout);
    let stopped = null;
    function stop(error) {
        if (!stopped) {
            stopped = error;
            pending.fail(error);
            failed(error);
        }
    }
    for (const resource of [connection, channel]) {
        resource.on('error', stop);
        resource.on('close', () => { stop(new Error('Journal closed')); });
    }
    channel.on('return', () => { stop(new Error('Unroutable journal entry')); });
    await channel.checkQueue(stream);
    await channel.prefetch(64);
    const cursor = replica.cursor();
    await channel.consume(stream, consume({ channel, trusted, stream, replica, pending, stop, changed }),
        { arguments: { 'x-stream-offset': cursor === null ? 'first' : cursor + 1 } });
    async function submit(signer, message) {
        if (stopped) { throw stopped; }
        const envelope = signedEntry(stream, signer, message);
        const id = envelope.signature;
        const result = pending.wait(id);
        const confirmed = new Promise((resolve, reject) => {
            channel.publish('', stream, bytes(envelope), { persistent: true, mandatory: true }, error => {
                if (error) { reject(error); }
                else { resolve(); }
            });
        });
        const [outcome] = await deadline(Promise.all([result, confirmed]), timeout);
        return outcome;
    }
    return { submit, async barrier(targetId) {
        const { result } = await submit(reader, { type: 'barrier', targetId });
        if (result !== 'CURRENT' || stopped) { throw commandError('UNAVAILABLE', 'Cannot verify timeline position'); }
    } };
}
