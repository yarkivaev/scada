import { jsonDigest } from '../../replication/canonicalJSON.js';
import { requirePhaseLease, signedPhaseRelay, validatePhaseGrant } from '../../../application/segmentState/phaseDelivery.js';

// One dedicated SQLite file belongs to exactly one grant. A restart must never
// reset the cursor, even if the holder or the generation has changed.
function checkpoint(db, scope) {
    const grant = jsonDigest(scope);
    db.exec(`CREATE TABLE IF NOT EXISTS phase_export (
        singleton INTEGER PRIMARY KEY CHECK(singleton=1), grant_digest TEXT NOT NULL,
        position INTEGER NOT NULL, pending TEXT)`);
    const select = db.prepare('SELECT position,pending FROM phase_export WHERE singleton=1 AND grant_digest=?');
    const initialize = db.prepare('INSERT OR IGNORE INTO phase_export VALUES(1,?,?,NULL)');
    const stage = db.prepare(`UPDATE phase_export SET pending=? WHERE singleton=1 AND grant_digest=?
        AND position=? AND (pending IS NULL OR pending=?)`);
    const complete = db.prepare(`UPDATE phase_export SET position=?,pending=NULL
        WHERE singleton=1 AND grant_digest=? AND position=? AND pending=?`);
    return {
        load() {
            initialize.run(grant, scope.baseline);
            const row = select.get(grant);
            if (!row) { throw new Error('PHASE_FENCED'); }
            return row;
        },
        stage(position, digest) {
            if (stage.run(digest, grant, position - 1, digest).changes !== 1) { throw new Error('PHASE_CONFLICT'); }
        },
        confirm(previous, next, digest) {
            if (next !== previous + 1 || complete.run(next, grant, previous, digest).changes !== 1) {
                throw new Error('PHASE_FENCED');
            }
            return true;
        }
    };
}

function transfer(settings, state, head, prior) {
    let digest;
    const replica = {
        readTarget() { return head; },
        async readChange(id, position) {
            const event = await settings.replica.readChange(id, position);
            if (event?.targetId !== id || event.position !== position) { throw new Error('PHASE_GAP'); }
            digest = jsonDigest(event);
            state.stage(position, digest);
            return event;
        }
    };
    const cursor = {
        load() { return prior.position; },
        advance(auth, previous, next) { return state.confirm(previous, next, digest); }
    };
    return signedPhaseRelay({ ...settings, replica, cursor })(1);
}

/** Export one committed change per call. After a lost reply, replay only the
 * pending digest against the same grant. Both head checks use one snapshot. */
export default function phaseExport({ db, scope: grant, metrics, ...delivery }) {
    const scope = Object.freeze({ ...grant });
    validatePhaseGrant(scope, delivery.signer.id);
    const state = checkpoint(db, scope);
    return async () => {
        try {
            await requirePhaseLease(delivery.lease, scope);
            const prior = state.load();
            const head = await delivery.replica.readTarget(scope.targetId);
            if (prior.pending !== null && head.revision <= prior.position) { throw new Error('PHASE_GAP'); }
            const next = await transfer({ ...delivery, scope }, state, head, prior);
            metrics?.observed(head.revision, next);
            return next > prior.position ? next : null;
        } catch (error) {
            metrics?.failed();
            throw error;
        }
    };
}
