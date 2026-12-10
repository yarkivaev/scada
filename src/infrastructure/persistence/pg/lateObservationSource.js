/** Read the existing durable input written by the Scala Supervisor. */
export default function lateObservationSource(pool) {
    return {
        async pending(taskId, limit) {
            const { rows } = await pool.query(`SELECT event_id AS "eventId",channel,time_ms AS "timeMs",value
                FROM classifier_late_input WHERE task_id=$1 AND NOT canonical_dispatched
                ORDER BY received_at,event_id LIMIT $2`, [taskId, limit]);
            return rows.map(row => { return { ...row, timeMs: Number(row.timeMs) }; });
        },
        async delivered(taskId, eventId) {
            await pool.query(`UPDATE classifier_late_input SET canonical_dispatched=TRUE WHERE task_id=$1 AND event_id=$2`,
                [taskId, eventId]);
        }
    };
}
