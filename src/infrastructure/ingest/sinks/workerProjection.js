// This records the delivery frontier, not an assertion that a buffered
// phase is already visible or that an operator piece is the entire phase.
const advance = `
    INSERT INTO segment_worker_projection AS prior
        (machine,kind,segment_id,revision,target_revision,name,projected_start,observed_end,closed)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
    ON CONFLICT (machine,kind,segment_id) DO UPDATE SET
        revision=EXCLUDED.revision,target_revision=EXCLUDED.target_revision,
        name=EXCLUDED.name,projected_start=EXCLUDED.projected_start,
        observed_end=EXCLUDED.observed_end,closed=EXCLUDED.closed
    WHERE EXCLUDED.target_revision >= prior.target_revision AND
        (EXCLUDED.revision > prior.revision OR
         (EXCLUDED.revision = prior.revision AND NOT prior.closed AND EXCLUDED.name = prior.name
          AND (EXCLUDED.observed_end > prior.observed_end OR
               (EXCLUDED.observed_end = prior.observed_end AND EXCLUDED.closed))))`;

export default async function workerProjection(dispatch, record, client) {
    const { machine, kind, segmentId, revision, targetRevision, name, start_time, end_time, duration } = record;
    const result = await client.query(advance, [machine, kind, segmentId, revision, targetRevision,
        name, start_time, end_time, duration !== 0]);
    if (result.rowCount) { await dispatch.accept(record, client); }
}
