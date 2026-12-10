const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const position = /^[1-9][0-9]{0,18}$/u;

export function decodePhaseCoverage(ranges,changes) {
    if (!Array.isArray(ranges) || !ranges.length || ranges.length > 256 || ranges.some((range,index) => {
        return !Array.isArray(range) || range.length !== 2 || !range.every(value => {
            return Number.isSafeInteger(value) && Number.isFinite(new Date(value).getTime());
        }) || range[1] <= range[0] || (index > 0 && ranges[index-1][1] >= range[0]);
    })) { throw new TypeError('Invalid phase replica coverage'); }
    const ordered = [...changes].sort((left,right) => { return Date.parse(left.startTime)-Date.parse(right.startTime); });
    let lastEnd = -Infinity;
    for (const {kind,startTime,row} of ordered) {
        const start = Date.parse(startTime);
        const end = row ? Date.parse(row.end_time) : start;
        if (kind !== 'phase' || !ranges.some(([from,to]) => { return from <= start && start < to && end <= to; }) ||
            (row && (lastEnd > start || end <= start || !Number.isFinite(row.duration) || row.duration <= 0 ||
                Math.abs(row.duration*1000-(end-start)) > 1))) {
            throw new TypeError('Replica phases exceed or overlap the closed coverage');
        }
        if (row) { lastEnd = end; }
    }
    return ranges;
}

export function decodeTimelineChange(body) {
    const change = body.timelineChange;
    if (!change || !['segment', 'segment-delete'].includes(body.type) || typeof body.machine !== 'string' ||
        !uuid.test(change.origin) || typeof change.position !== 'string' || !position.test(change.position) ||
        BigInt(change.position) > 9223372036854775807n || typeof change.kind !== 'string' || !change.kind ||
        typeof change.startTime !== 'string' || !Number.isFinite(Date.parse(change.startTime))) {
        throw new TypeError('Invalid timeline change');
    }
    const {row} = change;
    if (body.type === 'segment-delete' ? row !== null :
        (!row || row.machine !== body.machine || row.kind !== change.kind || row.start_time !== change.startTime ||
         typeof row.name !== 'string' || !Number.isFinite(Date.parse(row.end_time)) || !Number.isFinite(Date.parse(row.updated_at)))) {
        throw new TypeError('Invalid timeline change row');
    }
    return { machine: body.machine, type: body.type, timelineChange: change };
}

export function decodeTimelineChanges(body) {
    if (!Array.isArray(body.timelineChanges) || body.timelineChanges.length < 1 || body.timelineChanges.length > 256) {
        throw new TypeError('Invalid timeline correction changes');
    }
    const timelineChanges = body.timelineChanges.map(change => {
        return decodeTimelineChange({type:change?.row === null ? 'segment-delete' : 'segment',
            machine:body.machine,timelineChange:change}).timelineChange;
    });
    const firstOrigin = timelineChanges[0].origin;
    if (timelineChanges.some(change => { return change.kind !== 'phase' || change.origin !== firstOrigin; }) ||
        new Set(timelineChanges.map(change => { return Date.parse(change.startTime); })).size !== timelineChanges.length) {
        throw new TypeError('Duplicate or non-phase timeline correction changes');
    }
    return {machine:body.machine,type:body.type,timelineChanges};
}

export async function upsertReplicaRow(client, row) {
    const columns = 'machine,kind,name,start_time,end_time,duration,options,tags,properties,resolved,consumed,updated_at';
    await client.query(`INSERT INTO segments(${columns}) SELECT ${columns} FROM jsonb_populate_record(NULL::segments,$1::jsonb)
        ON CONFLICT(machine,kind,start_time) DO UPDATE SET name=EXCLUDED.name,end_time=EXCLUDED.end_time,
        duration=EXCLUDED.duration,options=EXCLUDED.options,tags=EXCLUDED.tags,properties=EXCLUDED.properties,
        resolved=EXCLUDED.resolved,consumed=EXCLUDED.consumed,updated_at=EXCLUDED.updated_at`,[JSON.stringify(row)]);
}

export async function claimTimelineChange(client, machine, {origin,position: sequence,kind,startTime}) {
    const claimed = await client.query(`INSERT INTO timeline_replica_positions(machine,kind,start_time,origin,position)
        VALUES($1,$2,$3,$4,$5) ON CONFLICT(machine,kind,start_time,origin)
        DO UPDATE SET position=EXCLUDED.position WHERE timeline_replica_positions.position < EXCLUDED.position`,
    [machine,kind,startTime,origin,sequence]);
    return claimed.rowCount > 0;
}

async function supersededByCoverage(client,machine,{origin,position:sequence,startTime,row}) {
    const {rows:[check]} = await client.query(`SELECT EXISTS (SELECT FROM timeline_replica_coverage
        WHERE machine=$1 AND origin=$2 AND position >= $3 AND end_time > $4::timestamptz
            AND (start_time < $5::timestamptz OR ($4::timestamptz = $5::timestamptz AND start_time = $4::timestamptz))) AS newer`,
    [machine,origin,sequence,startTime,row?.end_time ?? startTime]);
    return check.newer;
}

export default async function applyTimelineReplica(client, machine, change) {
    const {kind,startTime,row} = change;
    if (kind === 'phase' && await supersededByCoverage(client,machine,change)) { return false; }
    if (!await claimTimelineChange(client,machine,change)) { return false; }
    if (row) { await upsertReplicaRow(client,row); }
    else { await client.query('DELETE FROM segments WHERE machine=$1 AND kind=$2 AND start_time=$3',[machine,kind,startTime]); }
    return true;
}
