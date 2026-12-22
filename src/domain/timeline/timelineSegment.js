/**
 * Immutable timeline segment with half-open time bounds.
 *
 * @param {object} row - segment with ISO start and end timestamps
 * @returns {object} segment with startMs, endMs, intersects
 *
 * @example
 *   const item = timelineSegment({ start: '2026-01-01T00:00:00.000Z', end: '2026-01-01T01:00:00.000Z' });
 *   item.intersects(0, Date.parse('2026-01-01T00:30:00.000Z'));
 */
export default function timelineSegment(row) {
    const start = new Date(row.start).getTime();
    const end = new Date(row.end).getTime();
    return {
        startMs() {
            return start;
        },
        endMs() {
            return end;
        },
        intersects(windowStart, windowEnd) {
            return end > windowStart && start < windowEnd;
        }
    };
}
