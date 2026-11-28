/**
 * Asks Postgres for the cycle phase at each off-segment start.
 * The (machine, kind, start_time) index walks backward to the nearest
 * cycle anchor and returns one phase id per instant, not the history.
 *
 * @param {object} pool - pg pool
 * @param {string} machineId - machine id
 * @param {Array<object>} rows - window rows, including ones not stored yet
 * @param {object} anchors - start id and stop ids
 * @param {Array<string>} enters - phase enter ids
 * @returns {Promise<Map<number, string>>} start epoch ms to phase id
 *
 * @example
 *   const phases = await cyclePhaseQuery(pool, 'meter-a', rows, anchors, enters);
 */
const phaseSql = `WITH incoming AS (
    SELECT u.start_time, u.tags
    FROM unnest($2::timestamptz[], $3::text[]) AS u(start_time, tags)
), ask AS (
    SELECT DISTINCT asked.moment
    FROM unnest($4::timestamptz[]) AS asked(moment)
), bounds AS (
    SELECT min(moment) AS oldest, max(moment) AS newest FROM ask
), stored_anchor AS (
    SELECT hit.start_time, hit.tags
    FROM bounds
    LEFT JOIN LATERAL (
        SELECT s.start_time, s.tags
        FROM segments s
        WHERE s.machine = $1 AND s.kind = 'phase' AND s.start_time < bounds.oldest
          AND EXISTS (
              SELECT 1 FROM unnest($9::text[]) AS needle
              WHERE position(needle in s.tags) > 0
          )
        ORDER BY s.start_time DESC
        LIMIT 1
    ) hit ON true
), memory_anchor AS (
    SELECT i.start_time, i.tags
    FROM incoming i
    CROSS JOIN bounds
    WHERE i.start_time < bounds.oldest
      AND EXISTS (
          SELECT 1 FROM unnest($9::text[]) AS needle
          WHERE position(needle in i.tags) > 0
      )
    ORDER BY i.start_time DESC
    LIMIT 1
), anchor AS (
    SELECT picked.start_time, picked.tags
    FROM (
        SELECT start_time, tags FROM stored_anchor WHERE start_time IS NOT NULL
        UNION ALL
        SELECT start_time, tags FROM memory_anchor
    ) AS picked
    ORDER BY picked.start_time DESC
    LIMIT 1
), events AS (
    SELECT start_time, tags FROM anchor
    UNION ALL
    SELECT s.start_time, s.tags
    FROM segments s
    WHERE s.machine = $1 AND s.kind = 'phase'
      AND s.start_time < (SELECT newest FROM bounds)
      AND s.start_time >= COALESCE((SELECT start_time FROM anchor), (SELECT oldest FROM bounds))
      AND ((SELECT start_time FROM anchor) IS NULL OR s.start_time > (SELECT start_time FROM anchor))
      AND NOT EXISTS (
          SELECT 1 FROM incoming i WHERE i.start_time = s.start_time
      )
      AND EXISTS (
          SELECT 1 FROM unnest($8::text[]) AS needle
          WHERE position(needle in s.tags) > 0
      )
    UNION ALL
    SELECT i.start_time, i.tags
    FROM incoming i
    WHERE i.start_time < (SELECT newest FROM bounds)
      AND i.start_time >= COALESCE((SELECT start_time FROM anchor), (SELECT oldest FROM bounds))
      AND ((SELECT start_time FROM anchor) IS NULL OR i.start_time > (SELECT start_time FROM anchor))
      AND EXISTS (
          SELECT 1 FROM unnest($8::text[]) AS needle
          WHERE position(needle in i.tags) > 0
      )
), expanded AS (
    SELECT e.start_time, t.ord, t.elem
    FROM events e
    CROSS JOIN LATERAL jsonb_array_elements_text(
        CASE
            WHEN e.tags IS NOT NULL AND left(btrim(e.tags), 1) = '[' THEN e.tags::jsonb
            ELSE '[]'::jsonb
        END
    ) WITH ORDINALITY AS t(elem, ord)
    WHERE t.elem = $5 OR t.elem = ANY($6::text[]) OR t.elem = ANY($7::text[])
)
SELECT ask.moment,
    CASE
        WHEN anchor_hit.elem IS NULL OR anchor_hit.elem <> $5 THEN 'idle'
        WHEN enter_hit.elem IS NULL THEN $5
        ELSE enter_hit.elem
    END AS phase
FROM ask
LEFT JOIN LATERAL (
    SELECT e.elem, e.start_time, e.ord
    FROM expanded e
    WHERE e.start_time < ask.moment
      AND (e.elem = $5 OR e.elem = ANY($6::text[]))
    ORDER BY e.start_time DESC, e.ord DESC
    LIMIT 1
) anchor_hit ON true
LEFT JOIN LATERAL (
    SELECT e.elem
    FROM expanded e
    WHERE anchor_hit.elem = $5
      AND e.start_time < ask.moment
      AND (e.start_time > anchor_hit.start_time OR (e.start_time = anchor_hit.start_time AND e.ord > anchor_hit.ord))
      AND e.elem = ANY($7::text[])
    ORDER BY e.start_time DESC, e.ord DESC
    LIMIT 1
) enter_hit ON true`;

function momentOf(row) {
    const raw = row.start || row.start_time || row.startTime;
    return raw instanceof Date ? raw : new Date(raw);
}

function tagText(tags) {
    if (Array.isArray(tags)) {
        return JSON.stringify(tags);
    }
    if (typeof tags === 'string' && tags.startsWith('[')) {
        return tags;
    }
    return '[]';
}

function quoted(ids) {
    return ids.map((id) => {
        return `"${id}"`;
    });
}

export default async function cyclePhaseQuery(pool, machineId, rows, anchors, enters) {
    const offs = rows.filter((row) => {
        return row.name === 'off';
    });
    if (offs.length === 0) {
        return new Map();
    }
    const anchorIds = [anchors.start, ...anchors.stops];
    const result = await pool.query(phaseSql, [
        machineId,
        rows.map(momentOf),
        rows.map((row) => {
            return tagText(row.tags);
        }),
        offs.map(momentOf),
        anchors.start,
        anchors.stops,
        enters,
        quoted([...anchorIds, ...enters]),
        quoted(anchorIds)
    ]);
    const found = new Map();
    result.rows.forEach((row) => {
        found.set(new Date(row.moment).getTime(), row.phase);
    });
    return found;
}
