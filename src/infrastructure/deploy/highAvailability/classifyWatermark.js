/**
 * Publishes this node's history watermarks so failback waits for catch-up.
 *
 * {{{
 * tagged([{ nodeId: 'alpha' }], { 'classify-watermark~alpha~mix': { observationMs: 8, segmentEndMs: 8 } }, 'mix')
 * }}}
 */

import jsonAssignments from '../../../application/control/jsonAssignments.js';

async function fetchWatermark(url) {
    if (!url) { return undefined; }
    try {
        const response = await fetch(url, { signal: AbortSignal.timeout(2000) });
        if (!response.ok) { return undefined; }
        const body = await response.json();
        const observationMs = Number(body.observationMs);
        const segmentEndMs = Number(body.segmentEndMs);
        if (!Number.isSafeInteger(observationMs) || !Number.isSafeInteger(segmentEndMs)) { return undefined; }
        return { observationMs, segmentEndMs };
    } catch {
        return undefined;
    }
}

/** Merge the stored watermark onto the report the gate already uses. */
export function tagged(reports, assignments, group) {
    return reports.map((row) => {
        const mark = assignments[`classify-watermark~${row.nodeId}~${group}`] ?? assignments[`classify-watermark~${row.nodeId}`];
        return mark ? { ...row, observationMs: mark.observationMs, segmentEndMs: mark.segmentEndMs } : row;
    });
}

/** Write this node's observation and segment watermarks for every local group. */
export async function stamp(ctx) {
    const node = ctx.env.CONTROL_NODE_ID;
    const url = ctx.env.CONTROL_WATERMARK_URL ?? ctx.rules?.watermarkUrls?.[node];
    const mark = ctx.watermark ? await ctx.watermark(ctx) : await fetchWatermark(url);
    if (!mark) { return; }
    const groups = Object.keys(ctx.local ?? {});
    const assignments = jsonAssignments(ctx.call, ctx.prefix);
    await Promise.all([node, ...groups.map((group) => { return `${node}~${group}`; })].map((suffix) => {
        return assignments.write(`classify-watermark~${suffix}`, mark);
    }));
}
