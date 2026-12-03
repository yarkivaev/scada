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
    if (protectedSplit(prior) && (!keepsIdentity || !sameGeometry(prior,next))) { throw phaseCorrectionConflict(); }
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

/** Reconciles only the phase range covered by the processor's previous and corrected projections. */
export default async function phaseCorrection(client, record, {computedProperties, anchor}) {
    const {machine,expected,pieces} = record;
    if (anchor && expected.some(row => { return row.start_time === anchor; }) &&
        !pieces.some(row => { return row.start_time === anchor; })) { throw phaseCorrectionConflict(); }
    const previous = await currentPhases(client,record,anchor);
    const replacements = new Map(pieces.map(row => { return [row.start_time,row]; }));
    if (previous.length !== expected.length || previous.some((row,index) => {
        return row.start_time.toISOString() !== expected[index].start_time || !sameGeometry(row,expected[index]);
    })) { throw phaseCorrectionConflict(); }
    const obsolete = [];
    previous.forEach((row,index) => {
        const start = expected[index].start_time;
        const next = preserve(row,expected[index],replacements.get(start),computedProperties);
        if (next) { replacements.set(start,next); }
        else { obsolete.push(start); }
    });
    const rows = [...replacements.values()];
    // Write shorter surviving rows before introducing starts within their former extent on replicas.
    const survives = new Set(expected.map(row => { return row.start_time; }));
    await replacePhases(client,machine,obsolete,rows.filter(row => { return survives.has(row.start_time); }));
    await replacePhases(client,machine,[],rows.filter(row => { return !survives.has(row.start_time); }));
}
