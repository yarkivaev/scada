import { z } from 'zod';

const interval = z.object({ start: z.number().int(), end: z.number().int() }).refine(row => { return row.start < row.end; });

function union(ranges) {
    const joined = [];
    const sorted = z.array(interval).parse(ranges).sort((a, b) => { return a.start - b.start; });
    for (const { start, end } of sorted) {
        const previous = joined.at(-1);
        if (previous && previous.end >= start) { previous.end = Math.max(previous.end, end); }
        else { joined.push({ start, end }); }
    }
    return joined;
}

function intersect(coverage, ranges) {
    const other = union(ranges);
    const common = [];
    let left = 0;
    let right = 0;
    while (left < coverage.length && right < other.length) {
        const start = Math.max(coverage[left].start, other[right].start);
        const end = Math.min(coverage[left].end, other[right].end);
        if (start < end) { common.push({ start, end }); }
        if (coverage[left].end <= other[right].end) { left += 1; }
        else { right += 1; }
    }
    return common;
}

/** Combine a replica position with independently certified coverage from each required input. */
export default function historicalContext({ archive, rules, sources }) {
    return async function readContext(request, { signal } = {}) {
        const { targetId, requiredContext, rulesVersion } = request;
        const { start, end } = interval.parse(requiredContext);
        const mandatory = Object.hasOwn(rules, rulesVersion) ? rules[rulesVersion] : [];
        signal?.throwIfAborted();
        const [snapshot, inputs] = await Promise.all([
            archive.timelineSnapshot(targetId, { from: start, to: end }),
            Promise.all(mandatory.map(async id => {
                const source = sources.get(id);
                if (!source) { return [id, { coverage: [], points: [] }]; }
                return [id, await source(request, { signal })];
            }))
        ]);
        signal?.throwIfAborted();
        const coverage = inputs.reduce((covered, [, evidence]) => { return intersect(covered, evidence.coverage); },
            mandatory.length ? [{ start, end }] : []);
        return { ...snapshot, coverage, inputs: Object.fromEntries(inputs.map(([id, evidence]) => { return [id, evidence.points]; })) };
    };
}
