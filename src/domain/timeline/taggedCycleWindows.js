/** Resolve cycles intersecting a half-open window using configured start and stop tags. */
export default function taggedCycleWindows(timeline, range, { start, stops }) {
    const from = new Date(range.from).getTime();
    const to = new Date(range.to).getTime();
    const now = range.now === undefined ? Date.now() : new Date(range.now).getTime();
    const windowEnd = Math.min(to, now);
    const starts = timeline.anchorStarts(start, -1, Number.MAX_SAFE_INTEGER);
    return starts.flatMap((cycleStart, index) => {
        const nextStart = starts[index + 1];
        const nextStop = Math.min(...stops.map((tag) => {
            return timeline.anchorStarts(tag, cycleStart, Number.MAX_SAFE_INTEGER)[0] ?? Infinity;
        }));
        const closedEnd = Math.min(nextStart > cycleStart ? nextStart : Infinity, nextStop);
        const end = Math.min(closedEnd, windowEnd);
        return end > from && cycleStart < windowEnd ? [{ start: cycleStart, end, open: closedEnd > windowEnd }] : [];
    });
}
