import { phaseFamily } from '../../../application/segmentState/phaseFamily.js';

const origin = `CASE WHEN s.name='off' AND left(btrim(s.properties),1)='{'
    AND (s.properties::jsonb->>'split_of') ~ '^[0-9]{1,15}$'
    THEN to_timestamp((s.properties::jsonb->>'split_of')::bigint/1000.0)
    ELSE s.start_time END`;

// Allocate once on the authoritative node. Identity survives a corrected start
// through the FK. Do not assign the ID of a retired row to its replacement.
async function register(pool, machine, starts) {
    await pool.query(`INSERT INTO phase_identity AS old(machine,kind,start_time,name,segment_id)
        SELECT s.machine,s.kind,s.start_time,s.name,COALESCE(p.segment_id,gen_random_uuid())
        FROM segments s LEFT JOIN phase_identity i USING(machine,kind,start_time)
        LEFT JOIN LATERAL (
            SELECT (array_agg(segment_id))[1] AS segment_id FROM segment_worker_projection w
            WHERE w.machine=s.machine AND w.kind=s.kind AND w.name=s.name
              AND w.projected_start=s.start_time AND NOT EXISTS (
                  SELECT FROM phase_identity bound WHERE bound.segment_id=w.segment_id)
            HAVING count(*)=1
        ) p ON true
        WHERE s.machine=$1 AND s.kind='phase' AND s.start_time=ANY($2::timestamptz[])
          AND i.name IS DISTINCT FROM s.name ORDER BY s.start_time
        ON CONFLICT (machine,kind,start_time) DO UPDATE SET name=excluded.name,segment_id=excluded.segment_id
        WHERE old.name<>excluded.name`, [machine, starts]);
}

export async function families(pool, machine, starts) {
    if (!starts.length) { return new Map(); }
    await register(pool, machine, starts);
    const { rows } = await pool.query(`SELECT s.*,i.segment_id,i.name AS bound_name,i.start_time AS origin
        FROM segments s JOIN phase_identity i ON i.machine=s.machine AND i.kind=s.kind
            AND i.name=s.name AND i.start_time=${origin}
        WHERE s.machine=$1 AND s.kind='phase' AND i.start_time=ANY($2::timestamptz[])
        ORDER BY s.start_time`, [machine, starts]);
    const groups = new Map();
    for (const row of rows) {
        const key = Number(row.origin);
        if (!groups.has(key)) { groups.set(key, []); }
        groups.get(key).push(row);
    }
    return new Map([...groups].map(([key, parts]) => { return [key, phaseFamily(parts, key)]; }));
}

export async function byIdentity(pool, machine, id, lock = false) {
    const { rows } = await pool.query(`SELECT s.*,i.segment_id,i.name AS bound_name,i.start_time AS origin
        FROM phase_identity i JOIN segments s ON i.machine=s.machine AND i.kind=s.kind
        WHERE i.machine=$1 AND i.segment_id=$2 AND (s.start_time=i.start_time OR
            CASE WHEN left(btrim(s.properties),1)='{' THEN s.properties::jsonb->>'split_of' END
                = ((extract(epoch from i.start_time)*1000)::bigint)::text)
        ORDER BY s.start_time ${lock ? 'FOR UPDATE OF s,i' : ''}`, [machine, id]);
    if (!rows.length || rows[0].bound_name !== rows[0].name) { return null; }
    if (lock) {
        const { rowCount } = await pool.query(`SELECT 1 FROM segments
            WHERE machine=$1 AND kind='phase' AND start_time>$2
            AND ($3::timestamptz IS NULL OR start_time<$3)
            AND NOT start_time=ANY($4::timestamptz[]) LIMIT 1 FOR UPDATE`,
        [machine, rows[0].origin, Number(rows.at(-1).duration) ? rows.at(-1).end_time : null,
            rows.map(row => { return row.start_time; })]);
        if (rowCount) { return null; }
    }
    return phaseFamily(rows, Number(rows[0].origin));
}
