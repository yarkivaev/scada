import { publish, restore } from './orderedRestore.js';
import { jsonDigest } from '../../infrastructure/replication/canonicalJSON.js';
import { commandError } from './segmentCommand.js';

const roles = new Map(Object.entries({
    grant: 'controller', revoke: 'controller', transfer: 'controller', confirm: 'validator',
    propose: 'worker', edit: 'operator', import: 'migration', restore: 'migration', publish: 'migration', barrier: 'reader'
}));

function same(left, right) {
    return Boolean(left && right && left.worker === right.worker && left.epoch === right.epoch &&
        left.lease === right.lease && left.revision === right.revision);
}

function valid(next, epoch) {
    return Boolean(next && next.epoch === epoch + 1 && Number.isSafeInteger(next.epoch) &&
        [next.lease, next.revision, next.worker].every(value => { return typeof value === 'string' && value.length > 0; }));
}

function transition(tx, message, current) {
    const { type, next, owner } = message;
    if (type === 'grant' ? current.owner : !same(current.owner, owner)) { return 'STALE_GRANT'; }
    if (type !== 'revoke' && !valid(next, current.epoch)) { return 'STALE_GRANT'; }
    const replacement = type === 'revoke' ? null : next;
    for (const entry of current.pending) { tx.finish(entry, 'FENCED'); }
    tx.control({ epoch: replacement?.epoch ?? current.epoch, owner: replacement, pending: [], live: true });
    return type === 'revoke' ? 'REVOKED' : 'GRANTED';
}

function apply(tx, input) {
    const { change, request } = input;
    const { command, receipt, head, event, base } = change;
    const prior = tx.receipt(command.commandId);
    if (prior) {
        return prior.fingerprint === receipt.fingerprint ? 'DUPLICATE' : 'COMMAND_ID_REUSED';
    }
    if (tx.revision(command.targetId) !== base) { return 'STALE_TARGET'; }
    if (command.sourceRevisions.some(row => { return tx.revision(row.targetId) !== row.expectedRevision; })) {
        return 'STALE_DEPENDENCY';
    }
    if (head.revision !== base + 1 || event.position !== head.revision ||
        event.targetId !== command.targetId || event.commandId !== command.commandId ||
        receipt.fingerprint !== jsonDigest(command) || receipt.result.position !== head.revision) {
        throw commandError('INVALID_DECISION', 'Invalid prepared change');
    }
    tx.commit(change, request);
    return 'ACCEPTED';
}

function containsImport(command) {
    return command.segments.some(row => { return row.importId !== undefined; });
}

function permitted(type, command) {
    if (type === 'edit') {
        return command.markup.length && !command.segments.length && !command.retire.length && command.checkpoint === undefined;
    }
    if (type === 'import') {
        return command.segments.length && command.segments.every(row => { return Boolean(row.importId); }) &&
            !command.retire.length && !command.markup.length && command.checkpoint === undefined;
    }
    return !containsImport(command) && !command.markup.length;
}

function stage(tx, current, owner, offset, message) {
    if (!same(current.owner, owner)) { return 'FENCED'; }
    if (current.pending.length >= 16) { return 'BUSY'; }
    tx.stage(offset, message);
    tx.control({ ...current, pending: [...current.pending, { offset, id: message.id, digest: jsonDigest(message) }] });
    return 'PENDING';
}

function proposal(tx, message, current, offset) {
    const { type, change, targetId, owner } = message;
    if (change.command.targetId !== targetId || !permitted(type, change.command)) { return 'FORBIDDEN'; }
    if (type === 'import') { return current.live || current.digest ? 'SEALED' : apply(tx, message); }
    if (!current.live) { return 'NOT_PUBLISHED'; }
    if (type === 'edit') { return apply(tx, message); }
    return stage(tx, current, owner, offset, message);
}

function applyPrefix(tx, current, entries) {
    let interrupted = false;
    for (const entry of entries) {
        const value = tx.staged(entry.offset);
        if (jsonDigest(value) !== entry.digest) { throw new Error('Corrupt pending change'); }
        const result = interrupted ? 'RECALCULATE' : apply(tx, value);
        tx.finish(entry, result);
        if (!['ACCEPTED', 'DUPLICATE'].includes(result)) { interrupted = true; }
    }
    if (interrupted) {
        for (const entry of current.pending.slice(entries.length)) { tx.finish(entry, 'RECALCULATE'); }
    }
    tx.control({ ...current, pending: interrupted ? [] : current.pending.slice(entries.length) });
    return interrupted ? 'CONFLICT' : 'CONFIRMED';
}

function confirm(tx, message, current) {
    if (!same(current.owner, message.owner)) { return 'FENCED'; }
    const { entries } = message;
    if (!Array.isArray(entries) || !entries.length || entries.length > 16 ||
        jsonDigest(entries) !== jsonDigest(current.pending.slice(0, entries.length))) { return 'STALE_BATCH'; }
    return applyPrefix(tx, current, entries);
}

// The caller verifies the envelope and provides a target-scoped transaction.
// An epoch survives revocation. Neither a late transfer nor an old confirmation
// can revive a revoked owner. Decisions never depend on wall time during replay.
export default function orderedTimeline(tx, message, role, offset) {
    const { type } = message;
    if (!roles.has(type) || roles.get(type) !== role) { return 'FORBIDDEN'; }
    const current = tx.current();
    switch (type) {
        case 'restore': return restore(tx, message, current);
        case 'publish': return publish(tx, message, current);
        case 'grant':
        case 'transfer':
        case 'revoke':
            return current.live ? transition(tx, message, current) : 'NOT_PUBLISHED';
        case 'confirm': return confirm(tx, message, current);
        case 'barrier': return 'CURRENT';
        default: return proposal(tx, message, current, offset);
    }
}

// Freeze the membership before the linearizable read. No cached lease or
// mutable live queue may be consulted to expand an already checked prefix.
export async function confirmPrefix({ targetId, owner, pending }, lookup) {
    if (!owner || !pending.length) { return null; }
    const copy = structuredClone({ targetId, owner, entries: pending.slice(0, 16) });
    const now = await lookup(targetId);
    if (!same(now, copy.owner)) { throw commandError('FENCED', 'Assignment is absent or changed'); }
    return { ...copy, type: 'confirm' };
}
