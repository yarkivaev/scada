/** Convert persistence timestamps into timeline inputs, projecting an open end at the supplied clock. */
export function timelineSegments(rows, now) {
    return rows.map((row) => {
        return { name: row.name, start: row.start_time.toISOString(),
            end: (row.duration === 0 ? now : row.end_time).toISOString(),
            duration: row.duration, tags: row.tags, options: row.options, properties: row.properties };
    });
}

/** Bounds spanning a set of half-open measurement windows. */
export function measurementBounds(items, windowFor) {
    if (!items.length) { return null; }
    let start = Number.POSITIVE_INFINITY;
    let end = Number.NEGATIVE_INFINITY;
    for (const item of items) {
        const { start: lower, end: upper } = windowFor(item);
        if (lower < start) { start = lower; }
        if (upper > end) { end = upper; }
    }
    return { start: new Date(start), end: new Date(end) };
}

/** Add optional scaled peaks from half-open measurement windows. */
export function measurementPeaks(items, samples, { field, scale = 1, windowFor }) {
    return items.map((item) => {
        const { start, end } = windowFor(item);
        let peak = Number.NEGATIVE_INFINITY;
        for (const sample of samples) {
            const stamp = new Date(sample.timestamp).getTime();
            if (Number.isFinite(sample.value) && stamp >= start && stamp < end) {
                peak = Math.max(peak, sample.value);
            }
        }
        return { ...item, ...(peak !== Number.NEGATIVE_INFINITY && { [field]: peak * scale }) };
    });
}
