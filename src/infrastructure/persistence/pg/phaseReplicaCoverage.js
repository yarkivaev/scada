import { isDeepStrictEqual } from 'node:util';

function bounds(row) {
    return [new Date(row.start_time).getTime(),new Date(row.end_time).getTime()];
}

export function correctionCoverage(expected,pieces) {
    const rows = [...expected,...pieces];
    if (!rows.length || rows.some(row => { return !(row.duration > 0 && bounds(row)[1] > bounds(row)[0]); })) { return undefined; }
    return rows.map(bounds).sort((left,right) => { return left[0]-right[0]; }).reduce((ranges,range) => {
        const tail = ranges.at(-1);
        if (tail && range[0] <= tail[1]) { tail[1] = Math.max(tail[1],range[1]); }
        else { ranges.push(range); }
        return ranges;
    },[]);
}

function slice(row,from,to) {
    // Only the piece retaining the source start can own its physical UUID.
    const part = {...row,start_time:new Date(from).toISOString(),end_time:new Date(to).toISOString(),duration:(to-from)/1000};
    if (from !== bounds(row)[0]) { delete part.segment_id; }
    return part;
}

function exterior(row,ranges) {
    const [from,to] = bounds(row);
    if (from === to) { return ranges.some(([start,end]) => { return from >= start && from < end; }) ? [] : [row]; }
    const {parts,cursor} = ranges.reduce((state,[start,end]) => {
        if (end <= state.cursor || start >= to) { return state; }
        if (start > state.cursor) { state.parts.push(slice(row,state.cursor,start)); }
        return {parts:state.parts,cursor:Math.max(state.cursor,end)};
    },{parts:[],cursor:from});
    if (cursor < to) {
        const suffix = slice(row,cursor,to);
        parts.push(row.duration === 0 ? {...suffix,duration:0} : suffix);
    }
    return parts;
}

function properties(row) {
    try {
        const value = typeof row.properties === 'string' ? JSON.parse(row.properties) : row.properties;
        if (value === null || value === undefined) { return {}; }
        return typeof value === 'object' && !Array.isArray(value) ? value : {legacy_properties:row.properties};
    } catch { return {legacy_properties:row.properties}; }
}

export function replicaAnnotations(row,computedProperties) {
    return Object.fromEntries(Object.entries(properties(row)).filter(([key]) => {
        return !computedProperties.has(key);
    }));
}

export function replicaTags(row) {
    const tags = row.tags ?? null;
    if (typeof tags !== 'string') { return tags; }
    try { return JSON.parse(tags); }
    catch { return tags; }
}

function marked(row,computedProperties) {
    return replicaTags(row) !== null || row.consumed === false ||
        Object.keys(replicaAnnotations(row,computedProperties)).length > 0;
}

function preservesBoundary(row) {
    const props = properties(row);
    return ['split_of','split_root','split_at','reason_boundary_at'].some(key => { return Object.hasOwn(props,key); });
}

function inheritMark(row,prior,computedProperties) {
    if (!prior) { return row; }
    const annotations = replicaAnnotations(prior,computedProperties);
    return {...row,tags:prior.tags,options:prior.options,resolved:prior.resolved,consumed:prior.consumed,
        properties:JSON.stringify({...properties(row),...annotations})};
}

function cover(row,previous,computedProperties) {
    const [from,to] = bounds(row);
    const matching = previous.filter(prior => {
        const [start,end] = bounds(prior);
        return prior.name === row.name && start < to && end > from;
    });
    if (!matching.some(prior => { return marked(prior,computedProperties); })) { return [row]; }
    const [only] = matching;
    if (matching.length === 1 && !preservesBoundary(row) && !preservesBoundary(only) && !marked(row,computedProperties)) {
        return [inheritMark(row,only,computedProperties)];
    }
    const cuts = [...new Set([from,to,...matching.flatMap(prior => {
        return bounds(prior).filter(time => { return time > from && time < to; });
    })])].sort((a,b) => { return a-b; });
    return cuts.slice(0,-1).map((start,index) => {
        const end = cuts[index+1];
        const owner = matching.find(prior => {
            const [left,right] = bounds(prior);
            return marked(prior,computedProperties) && start >= left && end <= right;
        });
        return inheritMark(slice(row,start,end),owner,computedProperties);
    });
}

function sameMarkup(left,right) {
    return left.name === right.name && left.tags === right.tags && left.options === right.options &&
        left.resolved === right.resolved && left.consumed === right.consumed &&
        isDeepStrictEqual(properties(left),properties(right));
}

export function subtractCoveredRanges(ranges,covered) {
    return covered.reduce((remaining,[left,right]) => { return remaining.flatMap(([from,to]) => {
        if (left >= to || right <= from) { return [[from,to]]; }
        return [...(from < left ? [[from,left]] : []),...(right < to ? [[right,to]] : [])];
    }); },ranges);
}

/** Only an old-format closed row can provide bounded geometry for otherwise empty archive intervals. */
export function legacyPhaseExteriors(row, protectedRows) {
    if (!row || !Number.isFinite(row.duration) || row.duration <= 0) { return []; }
    const [from,to] = bounds(row);
    if (!(to > from) || Math.abs(row.duration*1000-(to-from)) > 1) { return []; }
    return subtractCoveredRanges([[from,to]],protectedRows.map(bounds).filter(([start,end]) => { return end > start; }))
        .map(([start,end]) => { return slice(row,start,end); });
}

function restrictToCoverage(row,ranges) {
    const [from,to] = bounds(row);
    return ranges.flatMap(([left,right]) => {
        const start = Math.max(from,left);
        const end = Math.min(to,right);
        return start < end ? [slice(row,start,end)] : [];
    });
}

/** Replace confirmed geometry while keeping archive intervals outside coverage and compatible operator annotations. */
export function projectCoveredPhases(previous,incoming,ranges,computedProperties) {
    const cuts = new Set([...previous,...incoming].filter(preservesBoundary).map(row => { return bounds(row)[0]; }));
    const rows = [...previous.flatMap(row => { return exterior(row,ranges); }),
        ...incoming.flatMap(row => { return restrictToCoverage(row,ranges).flatMap(part => { return cover(part,previous,computedProperties); }); })].sort((a,b) => { return bounds(a)[0]-bounds(b)[0]; });
    return rows.reduce((result,row) => {
        const prior = result.at(-1);
        if (prior && bounds(prior)[1] > bounds(row)[0]) {
            throw Object.assign(new Error('Conflicting archive geometry outside the correction coverage'),
                {writeCode:'ARCHIVE_EXTERIOR_CONFLICT'});
        }
        if (prior && prior.duration > 0 && row.duration > 0 && bounds(prior)[1] === bounds(row)[0] && !cuts.has(bounds(row)[0]) && sameMarkup(prior,row)) {
            result[result.length-1] = slice(prior,bounds(prior)[0],bounds(row)[1]);
        } else { result.push(row); }
        return result;
    },[]);
}
