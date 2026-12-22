import { intersects, intervalRelation, nested } from '../../../domain/segment/intervalRelation.js';

export function phaseCorrectionConflict() {
    return Object.assign(new Error('Timeline correction conflicts with stored phases or operator annotations'), {
        statusCode:409, writeCode:'PHASE_CORRECTION_CONFLICT', permanent:true
    });
}

function decoded(text) {
    try { return JSON.parse(text ?? 'null'); }
    catch { return text; }
}

function operatorProperties(prior, expected, computedProperties) {
    const stored = decoded(prior.properties);
    if (!stored || Array.isArray(stored) || typeof stored !== 'object') { return stored; }
    const baseline = decoded(expected.properties) ?? {};
    return Object.fromEntries(Object.entries(stored).filter(([key,value]) => {
        return !computedProperties.has(key) && value !== baseline[key];
    }));
}

function marked(prior, expected, annotations) {
    const tags = decoded(prior.tags) || [];
    const initial = decoded(expected.tags) || [];
    return prior.consumed === false || JSON.stringify(tags) !== JSON.stringify(initial) ||
        Boolean(annotations && (typeof annotations !== 'object' || Object.keys(annotations).length));
}

function protectedSplit(row) {
    const properties = decoded(row.properties);
    return properties && ['split_of','split_root','split_at'].some(key => { return Object.hasOwn(properties,key); });
}

function sameGeometry(prior, expected) {
    return prior.name === expected.name && (expected.duration === 0 ? prior.duration === 0 :
        prior.duration > 0 && prior.end_time.toISOString() === expected.end_time && Math.abs(prior.duration-expected.duration) <= 0.001);
}

function preserve(prior, expected, next, computedProperties) {
    const annotations = operatorProperties(prior, expected, computedProperties);
    const keepsIdentity = next?.name === prior.name;
    if (protectedSplit(prior) && (!keepsIdentity || intervalRelation(prior,next) !== 'equal' || !sameGeometry(prior,next))) { throw phaseCorrectionConflict(); }
    if (!keepsIdentity) {
        if (marked(prior,expected,annotations)) { throw phaseCorrectionConflict(); }
        return next;
    }
    const adjusted = marked(prior,expected,annotations) ? {
        ...next,tags:prior.tags,options:prior.options,resolved:prior.resolved
    } : next;
    let {properties} = next;
    if (typeof annotations === 'string') { ({properties} = prior); }
    else if (annotations && Object.keys(annotations).length) {
        properties = JSON.stringify({...decoded(next.properties),...annotations});
    }
    return {...adjusted,properties,consumed:prior.consumed};
}

export function lockPhaseCorrection(client) {
    // Exclude phantom inserts by writers that do not use the machine advisory lock.
    return client.query('LOCK TABLE segments IN SHARE ROW EXCLUSIVE MODE');
}

async function currentPhases(client, {machine,expected,pieces}, anchor) {
    const touched = [...expected,...pieces];
    const starts = touched.map(row => { return row.start_time; }).sort();
    const ends = touched.map(row => { return row.end_time; }).sort();
    await lockPhaseCorrection(client);
    const bounds = [machine,starts[0],starts.at(-1),ends.at(-1)];
    if (anchor) {
        const {rowCount} = await client.query(`
            SELECT 1 FROM contiguous_phase_inbox
            WHERE machine=$1 AND start_time >= $2 AND (start_time <= $3 OR start_time < $4) LIMIT 1`,bounds);
        if (rowCount) { throw phaseCorrectionConflict(); }
    }
    const {rows} = await client.query(`SELECT name,start_time,end_time,duration,tags,properties,options,resolved,consumed FROM segments
        WHERE machine=$1 AND kind='phase'
        AND ((start_time >= $2 AND start_time <= $3) OR (start_time < $4 AND end_time > $2))
        ORDER BY start_time`,bounds);
    return rows;
}

async function replacePhases(client,machine,old,newRows) {
    if (old.length) {
        await client.query("DELETE FROM segments WHERE machine=$1 AND kind='phase' AND start_time=ANY($2::timestamptz[])",
            [machine,old]);
    }
    if (!newRows.length) { return; }
    const columns = 'machine,kind,name,start_time,end_time,duration,options,tags,properties,resolved,consumed,updated_at';
    const fields = 'machine,kind,name,start_time,end_time,duration,options,tags,properties,resolved,coalesce(consumed,true),updated_at';
    await client.query(`INSERT INTO segments(${columns}) SELECT ${fields}
        FROM jsonb_populate_recordset(NULL::segments,$1::jsonb)
        ON CONFLICT(machine,kind,start_time) DO UPDATE SET name=EXCLUDED.name,end_time=EXCLUDED.end_time,
        duration=EXCLUDED.duration,options=EXCLUDED.options,tags=EXCLUDED.tags,properties=EXCLUDED.properties,
        resolved=EXCLUDED.resolved,updated_at=EXCLUDED.updated_at`,[JSON.stringify(newRows)]);
}

function matchesPhase(left, right) {
    return left.name === right.name && intersects(left,right);
}

function annotationTargets(previous, pieces) {
    return previous.map(prior => {
        const targets = pieces.filter(piece => { return matchesPhase(prior,piece); });
        const [target] = targets;
        if (targets.length !== 1 || !nested(prior,target) ||
            previous.some(other => { return other !== prior && matchesPhase(other,target); })) {
            return undefined;
        }
        return target;
    });
}

async function replaceCorrection(client, {machine,expected,pieces}, previous, computedProperties, targets) {
    const replacements = new Map(pieces.map(row => { return [row.start_time,row]; }));
    previous.forEach((row,index) => {
        const next = preserve(row,expected[index],targets[index],computedProperties);
        if (next) { replacements.set(next.start_time,next); }
    });
    const rows = [...replacements.values()];
    const priorStarts = expected.map(row => { return row.start_time; });
    const obsolete = priorStarts.filter(start => { return !replacements.has(start); });
    // Replica outbox observes obsolete identities before rows reuse their ranges.
    await replacePhases(client,machine,obsolete,rows.filter(row => { return priorStarts.includes(row.start_time); }));
    await replacePhases(client,machine,[],rows.filter(row => { return !priorStarts.includes(row.start_time); }));
}

function continuationBaseline(record, prior, right, computedProperties) {
    const start_time = prior.start_time.toISOString();
    const end_time = prior.end_time.toISOString();
    if (end_time > record.end_time) { return false; }
    if (prior.name !== record.name || protectedSplit(prior) ||
        (start_time !== record.start_time && start_time !== right)) { return undefined; }
    const baseline = {...record,start_time,end_time,duration:prior.duration};
    if (start_time === right && marked(prior,baseline,operatorProperties(prior,baseline,computedProperties))) {
        return undefined;
    }
    return baseline;
}

/**
 * Extend a phase using the classifier's observed continuity at a recovery boundary.
 * An independent phase or operator cut in the range leaves the current timeline alone.
 */
export async function recoveredPhaseCorrection(client, record, computedProperties) {
    const {machine,recoveredJoin} = record;
    const right = recoveredJoin && new Date(recoveredJoin.rightStart).toISOString();
    const probe = {machine,expected:right ? [{start_time:right,end_time:right}] : [],pieces:[record]};
    const previous = await currentPhases(client,probe);
    const rows = previous.map(prior => { return continuationBaseline(record,prior,right,computedProperties); });
    if (rows.includes(false)) { return false; }
    if (rows.includes(undefined)) { return undefined; }
    const correction = {machine,expected:rows,pieces:[record]};
    const targets = rows.map(row => { return row.start_time === record.start_time ? record : undefined; });
    await replaceCorrection(client,correction,previous,computedProperties,targets);
    return correction;
}

/** Reconciles only the phase range covered by the processor's previous and corrected projections. */
export default async function phaseCorrection(client, record, {computedProperties, anchor}) {
    const {expected,pieces} = record;
    if (anchor && expected.some(row => { return row.start_time === anchor; }) &&
        !pieces.some(row => { return row.start_time === anchor; })) { throw phaseCorrectionConflict(); }
    const previous = await currentPhases(client,record,anchor);
    if (previous.length !== expected.length || previous.some((row,index) => {
        const prior = expected[index];
        const exact = intervalRelation(row,prior) === 'equal';
        const legacyPoint = prior.duration === 0 && row.start_time.getTime() === row.end_time.getTime() &&
            row.start_time.toISOString() === prior.start_time;
        return !(exact || legacyPoint) || !sameGeometry(row,prior);
    })) { throw phaseCorrectionConflict(); }
    return replaceCorrection(client,record,previous,computedProperties,annotationTargets(expected,pieces));
}
