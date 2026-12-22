import { phaseFamily } from '../../../application/segmentState/phaseFamily.js';

const origin = `CASE WHEN s.name='off' AND left(btrim(s.properties),1)='{'
    AND (s.properties::jsonb->>'split_of') ~ '^[0-9]{1,15}$'
    THEN to_timestamp((s.properties::jsonb->>'split_of')::bigint/1000.0)
    ELSE s.start_time END`;

export async function families(pool, machine, starts) {
    if (!starts.length) { return new Map(); }
    const { rows } = await pool.query(`SELECT s.*,${origin} AS origin
        FROM segments s
        WHERE s.machine=$1 AND s.kind='phase' AND ${origin}=ANY($2::timestamptz[])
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
    const { rows } = await pool.query(`SELECT s.*,i.start_time AS origin
        FROM segments i JOIN segments s ON i.machine=s.machine AND i.kind=s.kind
        WHERE i.kind='phase' AND i.machine=$1 AND i.segment_id=$2 AND (s.start_time=i.start_time OR
            CASE WHEN left(btrim(s.properties),1)='{' THEN s.properties::jsonb->>'split_of' END
                = ((extract(epoch from i.start_time)*1000)::bigint)::text)
        ORDER BY s.start_time ${lock ? 'FOR UPDATE OF s,i' : ''}`, [machine, id]);
    if (!rows.length || rows[0].segment_id !== id) { return null; }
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
