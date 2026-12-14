function selection({ from = null, to = null, segmentId = null, latest = false }) {
    if (segmentId !== null && (typeof segmentId !== 'string' || !segmentId)) {
        throw new TypeError('Archive segment ID must be a nonempty string');
    }
    if (segmentId === null && !latest && (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to)) {
        throw new RangeError('Archive reads require increasing integer epoch bounds');
    }
    return [from, to, segmentId, latest];
}

export default async function segmentArchiveTimeline(pool, targetId, range) {
    const { rows: [snapshot] } = await pool.query(`WITH RECURSIVE selected AS (
        SELECT segment_id,start_time,document FROM segment_state_archive_segments
        WHERE target_id=$1 AND NOT retired AND document #>> '{data,phaseObservation}' IS DISTINCT FROM 'true'
            AND CASE WHEN $4::text IS NOT NULL THEN segment_id=$4
            WHEN $5::boolean THEN TRUE ELSE start_time < $3 AND (end_time IS NULL OR end_time > $2) END
        ORDER BY start_time DESC,segment_id LIMIT CASE WHEN $5 THEN 1 END
    ), lineage AS (
        SELECT segment_id,document FROM selected
        UNION
        SELECT ancestor.segment_id,ancestor.document FROM lineage
        CROSS JOIN LATERAL jsonb_array_elements_text(lineage.document->'predecessorIds') AS previous(id)
        JOIN segment_state_archive_segments ancestor ON ancestor.target_id=$1 AND ancestor.segment_id=previous.id
    ) SELECT coalesce((SELECT position FROM segment_state_archive_cursors WHERE target_id=$1),0) AS position,
        coalesce((SELECT jsonb_agg(document ORDER BY start_time,segment_id) FROM selected),'[]'::jsonb) AS segments,
        coalesce((SELECT jsonb_agg(document) FROM lineage),'[]'::jsonb) AS lineage,
        coalesce((SELECT jsonb_agg(mark.document) FROM segment_state_archive_markup mark
            JOIN lineage USING(segment_id) WHERE mark.target_id=$1),'[]'::jsonb) AS markup`, [targetId, ...selection(range)]);
    const { position, ...result } = snapshot;
    return { position: Number(position), ...result };
}
