import { isDeepStrictEqual } from 'node:util';
import { setTimeout as delay } from 'node:timers/promises';
import { confirmPrefix } from './orderedTimeline.js';

function assignment(current, lease) {
    const { targetId, owner, epoch } = current;
    if (!lease) { return owner && { type: 'revoke', targetId, owner }; }
    const { worker, revision } = lease;
    if (![worker, revision, lease.lease].every(value => { return typeof value === 'string' && value.length; })) {
        throw new Error('Incomplete assignment');
    }
    const next = { worker, revision, lease: lease.lease, epoch };
    if (isDeepStrictEqual(owner, next)) { return null; }
    next.epoch += 1;
    return { type: owner ? 'transfer' : 'grant', owner, next, targetId };
}

// Capture every candidate before the single linearizable transaction. No
// target can increase read frequency by adding work or replaying old input.
export default function orderedAssignments({ targets, replica, session, lookup, controller, validator }) {
    if (!targets.length || targets.length > 64 || new Set(targets).size !== targets.length) {
        throw new TypeError('Invalid assignment scope');
    }
    async function tick() {
        const snapshots = targets.map(id => { return structuredClone(replica.current(id)); }).filter(row => { return row.live; });
        if (!snapshots.length) { return; }
        const leases = await lookup(snapshots.map(row => { return row.targetId; }));
        if (snapshots.some(row => { return !leases.has(row.targetId); })) { throw new Error('Incomplete control read'); }
        await Promise.all(snapshots.map(async current => {
            const change = assignment(current, leases.get(current.targetId));
            if (change) { return session.submit(controller, change); }
            const batch = await confirmPrefix(current, () => { return current.owner; });
            return batch && session.submit(validator, batch);
        }));
    }
    async function run(signal, onFailure, interval = 500) {
        if (!Number.isSafeInteger(interval) || interval < 250) { throw new RangeError('Invalid poll interval'); }
        while (!signal.aborted) {
            // eslint-disable-next-line no-await-in-loop
            try { await tick(); } catch (error) { onFailure(error); }
            // eslint-disable-next-line no-await-in-loop
            await delay(interval);
        }
    }
    return { tick, run };
}
