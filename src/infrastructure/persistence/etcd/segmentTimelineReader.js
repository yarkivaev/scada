import { checkIndex, encodeKey, inverse } from './segmentTimelineIndex.js';

function decode(row) { return JSON.parse(Buffer.from(row.value,'base64').toString()); }
function path(root,id) { return `${root}/segments/${encodeURIComponent(id)}`; }
function visible(row) { return row && !row.retired && row.data?.phaseObservation !== true; }

async function page(call,revision,start,end,limit) {
    const result = await call('/v3/kv/range',{key:encodeKey(start),range_end:encodeKey(end),revision,limit:String(limit)});
    const rows = result.kvs ?? [];
    if (result.more && !rows.length) { throw new Error('Incomplete timeline range'); }
    const next = result.more ? `${Buffer.from(rows.at(-1).key,'base64').toString()}\0` : null;
    return { rows:rows.map(decode),next };
}

async function pages(context,start,end,limit=100) {
    const rows = [];
    let next = start;
    do {
        // eslint-disable-next-line no-await-in-loop
        const batch = await page(context.call,context.revision,next,end,limit);
        rows.push(...batch.rows);
        ({next} = batch);
    } while (next);
    return rows;
}

async function batchRead(context,ids,labels) {
    const {root,call,revision} = context;
    const success = ids.map(id => {
        const key = labels ? `${root}/labels/${encodeURIComponent(id)}/` : path(root,id);
        return {request_range:{key:encodeKey(key),revision,...(labels && {range_end:encodeKey(`${key.slice(0,-1)}0`),limit:'32'})}};
    });
    const result = await call('/v3/kv/txn',{compare:[],success,failure:[]});
    if (!result.succeeded || result.responses?.length !== ids.length) { throw new Error('Incomplete state transaction'); }
    return Promise.all(result.responses.map(({response_range:range},index) => {
        if (labels && range.more) {
            const prefix = `${root}/labels/${encodeURIComponent(ids[index])}`;
            return pages(context,`${prefix}/`,`${prefix}0`,32);
        }
        return (range.kvs ?? []).map(decode);
    }));
}

async function load(context,ids,labels=false) {
    const rows = [];
    for (let i=0;i<ids.length;i+=64) {
        // eslint-disable-next-line no-await-in-loop
        const batch = await batchRead(context,ids.slice(i,i+64),labels);
        rows.push(...batch.flat());
    }
    return rows;
}

async function candidates(context,{segmentId,latest,from,to}) {
    const {call,root,revision} = context;
    if (segmentId !== undefined) {
        if (!segmentId || typeof segmentId !== 'string') { throw new TypeError('Invalid segment ID'); }
        return (await load(context,[segmentId])).filter(visible);
    }
    if (!latest && (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from>=to)) {
        throw new RangeError('Expected increasing integer time bounds');
    }
    // Include every predecessor crossing the lower bound, even with overlapping phases.
    const entries = latest ? (await page(call,revision,`${root}/starts/`,`${root}/starts0`,1)).rows :
        await pages(context,`${root}/ends/`,`${root}/ends/${inverse(from)}`);
    const ids = entries.filter(([start]) => { return latest || start<to; }).map(([,id]) => { return id; });
    const segments = await load(context,ids);
    if (segments.length !== ids.length || segments.some((row,i) => {
        return row.segmentId !== ids[i] || !visible(row) || !latest && (row.start>=to || row.end!==null && row.end<=from);
    })) { throw new Error('Inconsistent timeline index'); }
    return segments.sort((a,b) => { return a.start-b.start || a.segmentId.localeCompare(b.segmentId); });
}

async function ancestry(context,segments) {
    const seen = new Map();
    let batch = segments;
    while (batch.length) {
        for (const row of batch) { seen.set(row.segmentId,row); }
        const parents = new Set(batch.flatMap(row => { return row.predecessorIds; }));
        const ids = [...parents].filter(id => { return !seen.has(id); });
        // eslint-disable-next-line no-await-in-loop
        batch = await load(context,ids);
        if (ids.length !== batch.length) { throw new Error('Incomplete timeline lineage'); }
    }
    return [...seen.values()];
}

async function snapshot(call,root,selection) {
    const result = await call('/v3/kv/range',{key:encodeKey(`${root}/head`)});
    const revision = result.header?.revision;
    if (!/^[1-9][0-9]*$/u.test(revision)) { throw new Error('Missing snapshot revision'); }
    const head = result.kvs?.length ? decode(result.kvs[0]) : {revision:0};
    checkIndex(head,true);
    const context = {call,root,revision};
    const segments = await candidates(context,selection);
    const lineage = await ancestry(context,segments);
    const markup = await load(context,lineage.map(row => { return row.segmentId; }),true);
    return {position:head.revision,segments,lineage,markup};
}

// etcd returns gRPC OUT_OF_RANGE (11) if compaction overtakes a pinned range.
// Retry the complete selection once, never just the missing page.
export default async function segmentTimelineReader(call,root,selection) {
    try { return await snapshot(call,root,selection); }
    catch (error) {
        if (Number(error.gatewayCode) !== 11) { throw error; }
        return snapshot(call,root,selection);
    }
}
