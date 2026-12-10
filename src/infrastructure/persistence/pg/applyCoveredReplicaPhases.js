import { isDeepStrictEqual } from 'node:util';
import { claimTimelineChange, upsertReplicaRow } from './timelineReplica.js';
import { projectCoveredPhases, replicaAnnotations, replicaTags, subtractCoveredRanges } from './phaseReplicaCoverage.js';

function annotationOf(row,computedProperties) {
    const tags = replicaTags(row);
    const properties = replicaAnnotations(row,computedProperties);
    if (tags === null && !Object.keys(properties).length && row.consumed !== false) {
        return null;
    }
    return {tags,properties,options:row.options ?? null,resolved:row.resolved ?? null,consumed:row.consumed ?? null};
}

async function preserveAnnotations(client,machine,rows,projected,{source,computedProperties}) {
    await rows.reduce(async (prior,row) => {
        await prior;
        const annotation = annotationOf(row,computedProperties);
        if (!annotation) { return; }
        const {name} = row;
        const start = new Date(row.start_time).toISOString();
        const end = new Date(row.end_time).toISOString();
        const retained = projected.some(piece => {
            return piece.name === name && new Date(piece.start_time).toISOString() === start &&
                new Date(piece.end_time).toISOString() === end &&
                isDeepStrictEqual(annotationOf(piece,computedProperties),annotation);
        });
        if (retained) { return; }
        // An archive correction can change phase identity. Retain the original operator evidence in its chronology.
        const payload = JSON.stringify({kind:'phase_replica_coverage',source,phase:{name,start,end},annotation});
        await client.query(`INSERT INTO user_decisions(machine,start_time,decided_at,payload)
            SELECT $1,$2,$3,$4 WHERE NOT EXISTS (
                SELECT FROM user_decisions WHERE machine=$1 AND start_time=$2 AND payload=$4
            )`,[machine,start,row.updated_at ?? start,payload]);
    },Promise.resolve());
}

async function coveredRows(client,machine,ranges) {
    const {rows} = await client.query(`SELECT DISTINCT s.* FROM segments s
        JOIN jsonb_to_recordset($2::jsonb) AS coverage(start_time timestamptz,end_time timestamptz)
          ON s.start_time < coverage.end_time
          AND (s.end_time > coverage.start_time OR (s.duration=0 AND s.start_time >= coverage.start_time))
        WHERE s.machine=$1 AND s.kind='phase' ORDER BY s.start_time`,[machine,ranges]);
    return rows;
}

async function newerRanges(client,{machine,origin,minimum,ranges},incoming) {
    const {rows} = await client.query(`WITH covered AS (
        SELECT * FROM jsonb_to_recordset($4::jsonb) AS coverage(start_time timestamptz,end_time timestamptz)
    ), proposed AS (
        SELECT * FROM jsonb_to_recordset($5::jsonb) AS phase(start_time timestamptz,end_time timestamptz)
    )
    SELECT p.start_time,p.end_time FROM timeline_replica_coverage p
        JOIN covered ON p.start_time < covered.end_time AND p.end_time > covered.start_time
        WHERE p.machine=$1 AND p.origin=$2 AND p.position >= $3
    UNION
    SELECT s.start_time,CASE WHEN s.duration=0 THEN greatest(s.end_time,covered.end_time) ELSE s.end_time END
        FROM timeline_replica_positions p
        JOIN segments s ON (s.machine,s.kind,s.start_time)=(p.machine,p.kind,p.start_time)
        JOIN covered ON s.start_time < covered.end_time
          AND (s.end_time > covered.start_time OR (s.duration=0 AND s.start_time >= covered.start_time))
        WHERE p.machine=$1 AND p.origin=$2 AND p.position >= $3 AND p.kind='phase'
    UNION
    SELECT proposed.start_time,proposed.end_time FROM timeline_replica_positions p
        JOIN proposed ON p.start_time=proposed.start_time
        WHERE p.machine=$1 AND p.origin=$2 AND p.position >= $3 AND p.kind='phase'
          AND NOT EXISTS (SELECT FROM segments s WHERE (s.machine,s.kind,s.start_time)=(p.machine,p.kind,p.start_time))
    `,[machine,origin,minimum,ranges,JSON.stringify(incoming.map(row => {
        return {start_time:row.start_time,end_time:row.end_time};
    }))]);
    return rows.map(row => { return [row.start_time.getTime(),row.end_time.getTime()]; });
}

async function saveCoverage(client,{machine,origin,maximum,ranges}) {
    await client.query(`WITH covered AS (
        SELECT * FROM jsonb_to_recordset($4::jsonb) AS range(start_time timestamptz,end_time timestamptz)
    ), obsolete AS (
        DELETE FROM timeline_replica_coverage previous USING covered
        WHERE previous.machine=$1 AND previous.origin=$2 AND previous.position < $3
          AND previous.start_time >= covered.start_time AND previous.end_time <= covered.end_time
          AND (previous.start_time, previous.end_time) <> (covered.start_time, covered.end_time)
    )
    INSERT INTO timeline_replica_coverage(machine,origin,start_time,end_time,position)
        SELECT $1,$2,start_time,end_time,$3 FROM covered
        ON CONFLICT (machine,origin,start_time,end_time) DO UPDATE SET position=greatest(timeline_replica_coverage.position,EXCLUDED.position)`,
    [machine,origin,maximum,ranges]);
}

function coverageJson(ranges) {
    return JSON.stringify(ranges.map(([start,end]) => { return {start_time:new Date(start),end_time:new Date(end)}; }));
}

function coverageDetails({machine,timelineChanges,phaseCoverage}) {
    const ranges = coverageJson(phaseCoverage);
    const {origin} = timelineChanges[0];
    const positions = timelineChanges.map(change => { return BigInt(change.position); });
    const minimum = String(positions.reduce((a,b) => { return a < b ? a : b; }));
    const maximum = String(positions.reduce((a,b) => { return a > b ? a : b; }));
    return {machine,origin,minimum,maximum,ranges};
}

async function replacePhases(client,machine,previous,projected) {
    await client.query(`DELETE FROM segments WHERE machine=$1 AND kind='phase' AND start_time=ANY($2::timestamptz[])`,
        [machine,previous.map(row => { return row.start_time; })]);
    await projected.reduce(async (prior,row) => {
        await prior;
        await upsertReplicaRow(client,row);
    },Promise.resolve());
}

/** Apply an edge's closed correction within its evidence, under the machine's segment transaction. */
export default async function applyCoveredReplicaPhases(client,record,computedProperties) {
    const {machine,timelineChanges,phaseCoverage} = record;
    const coverage = coverageDetails(record);
    const incoming = timelineChanges.flatMap(({row}) => { return row ? [row] : []; });
    const effective = subtractCoveredRanges(phaseCoverage,await newerRanges(client,coverage,incoming));
    if (!effective.length) { return false; }
    const ranges = coverageJson(effective);
    const previous = await coveredRows(client,machine,ranges);
    const projected = projectCoveredPhases(previous,incoming,effective,computedProperties);
    await preserveAnnotations(client,machine,previous,projected,{source:'archive',computedProperties});
    await preserveAnnotations(client,machine,incoming,projected,{source:'replica',computedProperties});
    await replacePhases(client,machine,previous,projected);
    await timelineChanges.reduce(async (prior,change) => {
        await prior;
        const at = Date.parse(change.startTime);
        if (effective.some(([from,to]) => { return at >= from && at < to; })) {
            await claimTimelineChange(client,machine,change);
        }
    },Promise.resolve());
    await saveCoverage(client,{...coverage,ranges});
    return true;
}
