import { createHash } from 'node:crypto';

export function transitionConflict(message) {
    return Object.assign(new Error(message), { statusCode: 409 });
}

export function checkpointState(state) {
    if (!state || typeof state !== 'object' || Array.isArray(state)) {
        throw new TypeError('An approved classifier checkpoint requires state');
    }
    const encoded = JSON.stringify(state);
    if (Buffer.byteLength(encoded)>1048576) { throw new TypeError('Approved classifier state exceeds checkpoint capacity'); }
    return JSON.parse(encoded);
}

export function anchorPolicy(input, boundary, timeScale) {
    const {from,at,observationDigest,state} = input ?? {};
    if (![from,at].every(Number.isSafeInteger) || from <= boundary || at-from < 30000*timeScale
        || at-from > 300000*timeScale || typeof observationDigest !== 'string' || !/^[0-9a-f]{64}$/u.test(observationDigest)) {
        throw new TypeError('Classifier resumption after a gap requires a verified observation interval');
    }
    return {from,at,observationDigest,state:checkpointState(state)};
}

export async function saveResumeAnchor(connection,machine,key,{policy,source,timeScale,cutoff}) {
    const {anchor} = policy;
    if (anchor.from<cutoff) { throw transitionConflict('Classifier resumption anchor lies outside retained observations'); }
    const {items,continuity} = await source.read(machine,anchor.from,anchor.at,30000*timeScale);
    const coordinates = items.map(({time,channel,value}) => { return [time,channel,value]; });
    const digest = createHash('sha256').update(JSON.stringify(coordinates)).digest('hex');
    if (items[0]?.time !== anchor.from || items.at(-1)?.time !== anchor.at || continuity.length !== 1 || digest !== anchor.observationDigest) {
        throw transitionConflict('Classifier resumption anchor observations have changed');
    }
    const later = await connection.query(`SELECT 1 FROM segments WHERE machine=$1 AND kind='phase'
        AND (start_time > $2 OR end_time > $2) LIMIT 1`,[machine,new Date(policy.until/timeScale)]);
    if (later.rowCount) { throw transitionConflict('Classifier resumption would cross a stored phase'); }
    const result = await connection.query(`INSERT INTO history_checkpoints(machine,classifier_key,time_ms,state,valid)
        VALUES($1,$2,$3,$4,true) ON CONFLICT DO NOTHING`,[machine,key,anchor.at,JSON.stringify(anchor.state)]);
    if (!result.rowCount) { throw transitionConflict('The classifier resumption checkpoint already exists'); }
}

