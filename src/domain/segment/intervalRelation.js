function bounds({start_time, end_time}) {
    if ([start_time,end_time].some(value => { return value === null || value === undefined; })) { throw new RangeError('Missing segment interval bounds'); }
    const start = new Date(start_time).getTime();
    const end = new Date(end_time).getTime();
    if (!Number.isFinite(start) || !Number.isFinite(end) || start > end) {
        throw new RangeError('Invalid segment interval');
    }
    return [start,end];
}

/** Half-open ranges. A point belongs to a range at its start, but not at its end. */
export function intervalRelation(left, right) {
    const [from,to] = bounds(left);
    const [otherFrom,otherTo] = bounds(right);
    if (from === otherFrom && to === otherTo) { return 'equal'; }
    if (to < otherFrom || otherTo < from) { return 'disjoint'; }
    if ((to === otherFrom && from < otherFrom) || (otherTo === from && otherFrom < from)) { return 'touches'; }
    if (from <= otherFrom && to >= otherTo) { return 'contains'; }
    if (otherFrom <= from && otherTo >= to) { return 'within'; }
    return from < otherFrom ? 'overlap-left' : 'overlap-right';
}

export function intersects(left, right) {
    const relation = intervalRelation(left,right);
    return relation !== 'touches' && relation !== 'disjoint';
}

export function nested(left, right) {
    return ['equal','contains','within'].includes(intervalRelation(left,right));
}

/** History folds exclude points at either boundary of a range. */
export function crossesInterior(left, right) {
    return new Date(left.start_time) < new Date(right.end_time) &&
        new Date(right.start_time) < new Date(left.end_time);
}
