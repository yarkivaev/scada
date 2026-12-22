import projectSegmentMarkup from './projectSegmentMarkup.js';

const day = 86_400_000;

function wholeSegmentDetails(segment, marks) {
    if (!marks.length) { return { tags: segment.data?.tags ?? [], properties: segment.data?.properties }; }
    const [mark] = marks;
    if (marks.length !== 1 || mark.conflict || mark.start !== segment.start || segment.end !== null && mark.end !== segment.end) {
        return { tags: [] };
    }
    return { tags: mark.tags ?? [mark.value], properties: mark.properties ?? segment.data?.properties };
}

function editableFields(segmentId, records) {
    return records.filter(mark => { return mark.segmentId === segmentId && mark.field !== undefined && mark.value !== null; })
        .map(({ annotationId, revision, field, start, end, value }) => { return { annotationId, revision, field, start, end, value }; });
}

function rows({ position, segments, lineage, markup }, kind) {
    const ancestors = new Map(lineage.map(row => { return [row.segmentId, row]; }));
    return segments.map(segment => {
        const { segmentId, revision, state, start, end, data } = segment;
        const marks = projectSegmentMarkup(segment, ancestors, markup);
        const legacyMarks = marks.filter(mark => { return mark.field === undefined; });
        const fieldAnnotations = editableFields(segmentId, markup);
        return {
            segmentId, revision, targetRevision: position, kind, name: state,
            start_time: new Date(start), end_time: new Date(end ?? start), duration: end === null ? 0 : (end - start) / 1000,
            options: data?.options, ...wholeSegmentDetails(segment, legacyMarks), markup: marks,
            ...(fieldAnnotations.length && { fieldAnnotations })
        };
    });
}

/** Read a target timeline and the reasons that apply to it from one replica position. */
export default function canonicalTimelineRead({ archive, targetId, kind = 'phase', clock = Date.now }) {
    async function read(selection) { return rows(await archive.timelineSnapshot(targetId, selection), kind); }
    return {
        list({ from, to, kinds } = {}) {
            if (kinds?.length && !kinds.includes(kind)) { return []; }
            const end = to === undefined ? clock() : new Date(to).getTime();
            return read({ from: from === undefined ? end - day : new Date(from).getTime(), to: end });
        },
        async rowById(segmentId) {
            const [row] = await read({ segmentId });
            return row ?? null;
        },
        latest(kinds) {
            return kinds?.length && !kinds.includes(kind) ? [] : read({ latest: true });
        },
        async pending() {
            const latest = await read({ latest: true });
            return latest.filter(row => {
                return row.duration === 0 && row.options?.length && !row.tags?.length && !row.markup.length;
            }).map(row => { return { ...row, id: row.segmentId }; });
        }
    };
}
