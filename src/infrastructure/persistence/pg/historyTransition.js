import { randomUUID } from 'node:crypto';
import { assertHistoryReady } from './historyAdmission.js';

export function transitionConflict(message) {
    return Object.assign(new Error(message), { statusCode: 409 });
}

export function transitionPolicy(input, timeScale) {
    if (input === undefined) { return undefined; }
    const { machine, fromKey, toKey, from, until, action } = input ?? {};
    const names = [machine, fromKey, toKey];
    if (names.some((value) => { return typeof value !== 'string' || !value.trim() || value.length > 200; })
        || fromKey === toKey || !['activate', 'rollback'].includes(action)
        || ![from, until].every((value) => { return Number.isSafeInteger(value) && value >= 0 && value % timeScale === 0; })
        || from >= until) {
        throw new TypeError('Classifier transition requires a machine, distinct keys and an explicit replay interval');
    }
    return Object.freeze({ machine, fromKey, toKey, from, until, action });
}

export async function registeredClassifier(connection, machine) {
    const { rows } = await connection.query(
        'SELECT classifier_key,previous_classifier_key,transition_work_id,transition_from_ms,transition_until_ms FROM history_classifiers WHERE machine=$1',
        [machine]
    );
    return rows[0];
}

export function scopedReplay(row) {
    if (!row?.transition_work_id) { return undefined; }
    return { id: row.transition_work_id, key: row.classifier_key, from: Number(row.transition_from_ms), until: Number(row.transition_until_ms) };
}

export function assertScopedWork(scope, workId, key, from, until) {
    if (scope && (workId !== scope.id || key !== scope.key || from !== scope.from || until !== scope.until)) {
        throw transitionConflict('History work lies outside the authorized classifier replay');
    }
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

async function assertIdle(connection, machine) {
    await assertHistoryReady(connection, machine);
    const { rowCount } = await connection.query(`SELECT 1 FROM history_work
        WHERE machine=$1 AND (started OR cursor_ms IS NOT NULL OR end_ms IS NOT NULL OR classifier_checkpoint IS NOT NULL
            OR correction_from IS NOT NULL OR correction_until IS NOT NULL) LIMIT 1`, [machine]);
    if (rowCount) { throw transitionConflict('Classifier has started or frozen history work'); }
}

function matchesScope(row, policy) {
    const scope = scopedReplay(row);
    return Boolean(scope && row.previous_classifier_key === policy.fromKey && scope.key === policy.toKey
        && scope.from === policy.from && scope.until === policy.until);
}

async function rollbackTransition(connection, machine, key, row, policy) {
    if (key !== policy.fromKey) { throw transitionConflict('Classifier rollback does not match the requested key'); }
    if (row?.classifier_key === key && !scopedReplay(row)) { return; }
    if (!matchesScope(row, policy)) { throw transitionConflict('Classifier rollback does not match the active replay'); }
    await assertIdle(connection, machine);
    await connection.query('DELETE FROM history_work WHERE id=$1 AND machine=$2', [row.transition_work_id, machine]);
    await connection.query(`UPDATE history_classifiers SET classifier_key=$2,previous_classifier_key=NULL,
        transition_work_id=NULL,transition_from_ms=NULL,transition_until_ms=NULL WHERE machine=$1`, [machine, key]);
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

export async function applyTransition(connection, machine, key, row, { policy, source, timeScale, cutoff }) {
    if (policy.action === 'rollback') {
        await rollbackTransition(connection, machine, key, row, policy);
        return;
    }
    if (key !== policy.toKey) { throw transitionConflict('Classifier transition does not match the requested key'); }
    if (matchesScope(row, policy)) { return; }
    if (row?.classifier_key !== policy.fromKey || scopedReplay(row)) {
        throw transitionConflict('Classifier transition does not match the registered key');
    }
    await assertIdle(connection, machine);
    await assertRetained(source, machine, policy, cutoff);
    await assertScopedSegments(connection, machine, policy, timeScale);
    const id = randomUUID();
    await connection.query('INSERT INTO history_work(id,machine,from_ms,until_ms) VALUES($1,$2,$3,$4)',
        [id, machine, policy.from, policy.until]);
    await connection.query(`UPDATE history_classifiers SET classifier_key=$2,previous_classifier_key=$3,
        transition_work_id=$4,transition_from_ms=$5,transition_until_ms=$6 WHERE machine=$1`,
    [machine, key, policy.fromKey, id, policy.from, policy.until]);
}
