import { jsonDigest } from '../../infrastructure/replication/canonicalJSON.js';

function relatedSegments(segment, ancestors) {
    const related = new Set();
    const pending = [segment];
    while (pending.length) {
        const current = pending.pop();
        if (current && current.state === segment.state && !related.has(current.segmentId)) {
            related.add(current.segmentId);
            for (const id of current.predecessorIds) { pending.push(ancestors.get(id)); }
        }
    }
    return related;
}

function clippedMarkup(segment, related, annotations) {
    return annotations.filter(mark => { return mark.value !== null && related.has(mark.segmentId); }).map(mark => {
        const follow = mark.segmentId === segment.segmentId && mark.field === undefined && mark.data?.followsPhaseEnd;
        const end = follow && segment.end !== null ? segment.end : Math.min(segment.end ?? Infinity, mark.end);
        return { ...mark, start: Math.max(segment.start, mark.start), end };
    }).filter(mark => { return mark.start < mark.end; });
}

function annotationValue({ value, data }) {
    return { value, ...(data?.tags && { tags: data.tags }), ...(data?.properties && { properties: data.properties }) };
}

function pieces(marks, segmentId, field) {
    const boundaries = [...new Set(marks.flatMap(({ start, end }) => { return [start, end]; }))].sort((a, b) => { return a - b; });
    return boundaries.slice(1).flatMap((end, index) => {
        const start = boundaries[index];
        const covering = marks.filter(mark => { return mark.start <= start && mark.end >= end; });
        const direct = covering.filter(mark => { return mark.segmentId === segmentId; });
        const active = direct.length ? direct : covering;
        if (active.length === 0) { return []; }
        const annotationIds = [...new Set(active.map(mark => { return mark.annotationId; }))].sort();
        const values = active.map(annotationValue);
        const unique = new Set(values.map(jsonDigest));
        return [{ start, end, annotationIds, ...(field !== undefined && { field }), ...(unique.size === 1 ? values[0] : { conflict: true }) }];
    });
}

/** Read projection only. Edits retain their original identity and source interval. */
export default function projectSegmentMarkup(segment, ancestors, annotations) {
    if (segment.retired) { return []; }
    const grouped = new Map([[undefined, []]]);
    for (const mark of clippedMarkup(segment, relatedSegments(segment, ancestors), annotations)) {
        if (!grouped.has(mark.field)) { grouped.set(mark.field, []); }
        grouped.get(mark.field).push(mark);
    }
    const fields = [...grouped.keys()].slice(1).sort();
    return [undefined, ...fields].flatMap(field => { return pieces(grouped.get(field), segment.segmentId, field); });
}
