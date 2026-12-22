/* eslint camelcase: off */
import { rawMetricsRange } from './metricsRelation.js';

function formatDateTime(value) {
    return value.toISOString().replace('Z', '').replace('T', ' ');
}

/** Find peak samples in topic bursts using only retained raw observations. */
export const metricBurstSql = `
SELECT
    topic,
    peak,
    occurred_at
FROM (
    SELECT
        topic,
        max(value) AS peak,
        argMax(ts, value) AS occurred_at,
        max(ts) AS ended_at,
        count() AS points
    FROM (
        SELECT
            topic,
            ts,
            value,
            sum(is_start) OVER (
                PARTITION BY topic
                ORDER BY ts
                ROWS UNBOUNDED PRECEDING
            ) AS burst_id
        FROM (
            SELECT
                topic,
                ts,
                value,
                if(
                    dateDiff(
                        'second',
                        lagInFrame(ts) OVER (
                            PARTITION BY topic
                            ORDER BY ts
                            ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING
                        ),
                        ts
                    ) > {gapSeconds:UInt32},
                    toUInt8(1),
                    toUInt8(0)
                ) AS is_start
            FROM ${rawMetricsRange('toUnixTimestamp64Milli({rangeFrom:DateTime64(3)})', 'toUnixTimestamp64Milli({rangeTo:DateTime64(3)})')}
            WHERE topic IN {topics:Array(String)}
              AND ts >= {rangeFrom:DateTime64(3)}
              AND ts <= {rangeTo:DateTime64(3)}
        )
    )
    GROUP BY topic, burst_id
)
WHERE points >= {minPoints:UInt32}
  AND peak >= {minPeak:Float64}
  AND dateDiff('second', ended_at, now64(3)) > {gapSeconds:UInt32}
ORDER BY topic, occurred_at
`;

/** Bounded peak queries across topics. The quiet window excludes incomplete bursts. */
export default function metricBursts(connection, { gapSeconds, minPoints, minPeak }) {
    if (typeof connection?.query !== 'function') { throw new TypeError('ClickHouse connection with query() is required for metric bursts'); }
    return {
        list(topics, { from, to }) {
            return connection.query(metricBurstSql, {
                topics, rangeFrom: formatDateTime(from), rangeTo: formatDateTime(to), gapSeconds, minPoints, minPeak
            });
        }
    };
}
