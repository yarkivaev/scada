import { createHash, randomUUID } from 'node:crypto';
import { assertHistoryReady } from './historyAdmission.js';
import { anchorPolicy,checkpointState,saveResumeAnchor,transitionConflict } from './historyReplayAnchor.js';

export { transitionConflict } from './historyReplayAnchor.js';

function predecessorPolicy(input, from, timeScale) {
    const { at, observationDigest, state, preserveOpening } = input ?? {};
    if (!Number.isSafeInteger(at) || at < 0 || at >= from || from-at > 60000*timeScale
        || typeof observationDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(observationDigest)
        || (preserveOpening !== undefined && preserveOpening !== true)) {
        throw new TypeError('An approved predecessor requires adjacent coordinates, an observation digest and classifier state');
    }
    return { at, observationDigest, state:checkpointState(state), ...(preserveOpening && { preserveOpening }) };
}

export function transitionPolicy(input, timeScale) {
    if (input === undefined) { return undefined; }
    const { machine, fromKey, toKey, from, until, action, predecessor, anchor } = input ?? {};
    const names = [machine, fromKey, toKey];
    if (names.some((value) => { return typeof value !== 'string' || !value.trim() || value.length > 200; })
        || fromKey === toKey || !['activate', 'rollback', 'resume'].includes(action)
        || ![from, until].every((value) => { return Number.isSafeInteger(value) && value >= 0 && value % timeScale === 0; })
        || from >= until) {
        throw new TypeError('Classifier transition requires a machine, distinct keys and an explicit replay interval');
    }
    return Object.freeze({ machine, fromKey, toKey, from, until, action,
        ...(action === 'activate' && predecessor !== undefined && { predecessor: predecessorPolicy(predecessor, from, timeScale) }),
        ...(action === 'resume' && anchor !== undefined && {anchor:anchorPolicy(anchor,until,timeScale)}) });
}

export async function registeredClassifier(connection, machine) {
    const { rows } = await connection.query(
        'SELECT classifier_key,previous_classifier_key,transition_work_id,transition_from_ms,transition_until_ms,resume_after_ms FROM history_classifiers WHERE machine=$1',
        [machine]
    );
    return rows[0];
}

export function scopedReplay(row) {
    if (!row?.transition_work_id) { return undefined; }
    return { id: row.transition_work_id, key: row.classifier_key, from: Number(row.transition_from_ms), until: Number(row.transition_until_ms) };
}

export async function replayBounds(connection, machine, observationSource) {
    const row = observationSource ? await registeredClassifier(connection, machine) : undefined;
    return { scope: scopedReplay(row), resumedAt: row?.resume_after_ms ? Number(row.resume_after_ms) : null };
}

export function assertResumedWork(boundary, until) {
    if (boundary !== null && (!Number.isSafeInteger(until) || until <= boundary)) {
        throw transitionConflict('History work predates the resumed classifier');
    }
}

export function assertScopedWork(scope, workId, key, from, until) {
    if (scope && (workId !== scope.id || key !== scope.key || from !== scope.from || until !== scope.until)) {
        throw transitionConflict('History work lies outside the authorized classifier replay');
    }
}

export function checkReplayCommit({scope,resumedAt}, workId, base) {
    assertScopedWork(scope, workId, base?.classifierKey, base?.from, base?.until);
    assertResumedWork(resumedAt, base?.until);
    if (scope && (!base.replace || !base.revision)) { throw transitionConflict('Bounded replay requires a staged correction'); }
}

export async function assertScopedSegments(connection, machine, scope, timeScale, segments = []) {
    if (!scope) { return; }
    const from = new Date(scope.from / timeScale);
    const until = new Date(scope.until / timeScale);
    if (segments.some((row) => {
        const start = new Date(row.start_time);
        const end = new Date(row.end_time);
        return !(start >= from && end <= until);
    })) { throw transitionConflict('Segment output lies outside the authorized classifier replay'); }
    const { rowCount } = await connection.query(`SELECT 1 FROM segments
        WHERE machine=$1 AND kind='phase' AND (start_time<$2 AND end_time>$2 OR start_time<=$3 AND end_time>$3)
        LIMIT 1`, [machine, from, until]);
    if (rowCount) { throw transitionConflict('A stored phase crosses the authorized replay boundary'); }
}

async function assertIdle(connection, machine, reservedWorkId, until) {
    await assertHistoryReady(connection, machine, until);
    const { rowCount } = await connection.query(`SELECT 1 FROM history_work
        WHERE machine=$1 AND (started OR cursor_ms IS NOT NULL OR end_ms IS NOT NULL OR classifier_checkpoint IS NOT NULL
            OR correction_from IS NOT NULL OR correction_until IS NOT NULL)
        AND NOT (id IS NOT DISTINCT FROM $2::uuid
            AND COALESCE(classifier_checkpoint ? 'predecessor',false)) LIMIT 1`, [machine, reservedWorkId]);
    if (rowCount) { throw transitionConflict('Classifier has started or frozen history work'); }
}

function matchesScope(row, policy) {
    const scope = scopedReplay(row);
    return Boolean(scope && row.previous_classifier_key === policy.fromKey && scope.key === policy.toKey
        && scope.from === policy.from && scope.until === policy.until);
}

async function resumeTransition(connection, machine, key, row, options) {
    const {policy} = options;
    if (key !== policy.toKey || row?.classifier_key !== key || row.previous_classifier_key !== policy.fromKey
        || Number(row.transition_from_ms) !== policy.from || Number(row.transition_until_ms) !== policy.until) {
        throw transitionConflict('Classifier resume does not match the authorized replay');
    }
    const after = policy.anchor?.at ?? policy.until;
    if (Number(row.resume_after_ms) === after && !row.transition_work_id) { return; }
    const result = await connection.query(`UPDATE history_classifiers SET transition_work_id=NULL,resume_after_ms=$5
        WHERE machine=$1 AND transition_work_id=$2
        AND NOT EXISTS (SELECT 1 FROM history_work WHERE id=$2)
        AND EXISTS (SELECT 1 FROM history_checkpoints WHERE machine=$1 AND classifier_key=$3 AND time_ms=$4 AND valid)`,
    [machine,row.transition_work_id,key,policy.until,after]);
    if (!result.rowCount) { throw transitionConflict('Classifier replay has not committed its final checkpoint'); }
    if (policy.anchor) { await saveResumeAnchor(connection,machine,key,options); }
}

async function rollbackTransition(connection, machine, key, row, policy) {
    if (key !== policy.fromKey) { throw transitionConflict('Classifier rollback does not match the requested key'); }
    if (row?.classifier_key === key && !scopedReplay(row)) { return; }
    if (!matchesScope(row, policy)) { throw transitionConflict('Classifier rollback does not match the active replay'); }
    await assertIdle(connection, machine, row.transition_work_id);
    await connection.query('DELETE FROM history_work WHERE id=$1 AND machine=$2', [row.transition_work_id, machine]);
    await connection.query(`UPDATE history_classifiers SET classifier_key=$2,previous_classifier_key=NULL,
        transition_work_id=NULL,transition_from_ms=NULL,transition_until_ms=NULL,resume_after_ms=NULL WHERE machine=$1`, [machine, key]);
}

async function assertRetained(source, machine, policy, cutoff) {
    if (policy.from < cutoff) {
        throw transitionConflict('Approved classifier replay lies outside retained observations');
    }
    const first = await source.read(machine, policy.from, policy.from, 0);
    const last = await source.read(machine, policy.until, policy.until, 0);
    if (!first.items.some(({ time }) => { return time === policy.from; })
        || !last.items.some(({ time }) => { return time === policy.until; })) {
        throw transitionConflict('Approved classifier replay endpoints require retained observations');
    }
}

function observedChannels(items) {
    return items.map(({ channel, value }) => { return [channel, value]; })
        .sort(([left], [right]) => { return left < right ? -1 : Number(left > right); });
}

/** An approved state must be immediately before the bounded scope, over the retained canonical inputs. */
export async function assertPredecessor(source, machine, from, { at, observationDigest, preserveOpening }) {
    const { items } = await source.read(machine, at, from-1, 0);
    if (!items.length || items.some((item) => { return item.time !== at; })) {
        throw transitionConflict('Approved classifier predecessor no longer borders the replay');
    }
    const coordinates = observedChannels(items);
    const actual = createHash('sha256').update(JSON.stringify([at, coordinates])).digest('hex');
    if (actual !== observationDigest) { throw transitionConflict('Approved classifier predecessor observations changed'); }
    if (preserveOpening) {
        const { items: opening } = await source.read(machine, from, from, 0);
        if (opening.some((item) => { return item.time !== from; })
            || JSON.stringify(observedChannels(opening)) !== JSON.stringify(coordinates)) {
            throw transitionConflict('The retained observations do not prove the same opening');
        }
    }
}

async function createReplayWork(connection, machine, key, { policy, source, timeScale, cutoff }) {
    const approved = policy.predecessor;
    const id = randomUUID();
    if (approved) {
        if (approved.at<cutoff) { throw transitionConflict('Approved classifier predecessor lies outside retained observations'); }
        await assertPredecessor(source, machine, policy.from, approved);
        const opening = await connection.query(`SELECT name FROM segments
            WHERE machine=$1 AND kind='phase' AND start_time=$2 AND duration=0`, [machine, new Date(policy.from/timeScale)]);
        if (opening.rowCount!==1) { throw transitionConflict('Approved classifier predecessor requires a stored open phase at the replay boundary'); }
        const checkpoint = { key, at: approved.at, state: approved.state,
            predecessor: { at: approved.at, observationDigest: approved.observationDigest, opening: opening.rows[0].name,
                ...(approved.preserveOpening && { preserveOpening: true }) } };
        await connection.query('INSERT INTO history_work(id,machine,from_ms,until_ms,classifier_checkpoint) VALUES($1,$2,$3,$4,$5)',
            [id, machine, policy.from, policy.until, checkpoint]);
    } else {
        await connection.query('INSERT INTO history_work(id,machine,from_ms,until_ms) VALUES($1,$2,$3,$4)',
            [id, machine, policy.from, policy.until]);
    }
    return id;
}

async function activateTransition(connection, machine, key, row, { policy, source, timeScale, cutoff }) {
    if (key !== policy.toKey) { throw transitionConflict('Classifier transition does not match the requested key'); }
    if (matchesScope(row, policy)) { return; }
    if (row?.classifier_key !== policy.fromKey || scopedReplay(row)) {
        throw transitionConflict('Classifier transition does not match the registered key');
    }
    await assertIdle(connection, machine, null, policy.until);
    await assertRetained(source, machine, policy, cutoff);
    await assertScopedSegments(connection, machine, policy, timeScale);
    const id = await createReplayWork(connection, machine, key, { policy, source, timeScale, cutoff });
    await connection.query(`UPDATE history_classifiers SET classifier_key=$2,previous_classifier_key=$3,
        transition_work_id=$4,transition_from_ms=$5,transition_until_ms=$6,resume_after_ms=NULL WHERE machine=$1`,
    [machine, key, policy.fromKey, id, policy.from, policy.until]);
}

export function applyTransition(connection, machine, key, row, options) {
    const { policy } = options;
    if (policy.action === 'resume') { return resumeTransition(connection, machine, key, row, options); }
    if (policy.action === 'rollback') { return rollbackTransition(connection, machine, key, row, policy); }
    return activateTransition(connection, machine, key, row, options);
}
