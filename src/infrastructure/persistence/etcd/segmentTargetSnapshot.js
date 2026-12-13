import { commandError } from '../../../application/segmentState/segmentCommand.js';
import { maxSnapshotRows } from '../../../application/segmentState/segmentSnapshot.js';

function encode(value) { return Buffer.from(value).toString('base64'); }

function prefixRange(prefix,limit) {
    return {request_range:{key:encode(`${prefix}/`),range_end:encode(`${prefix}0`),limit:String(limit+1)}};
}

function completeRows({response_range:range},limit) {
    if (!range) { throw new Error('Invalid snapshot range from the segment quorum'); }
    const rows = range.kvs ?? [];
    if (range.more || rows.length > limit || (range.count !== undefined && Number(range.count) !== rows.length)) {
        throw commandError('SNAPSHOT_CAPACITY','The segment quorum cannot return the complete bounded target');
    }
    return rows.map(row => { return JSON.parse(Buffer.from(row.value,'base64').toString()); });
}

/** All three ranges use one linearizable etcd read transaction and one MVCC revision. */
export default async function segmentTargetSnapshot(call,root,limit) {
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxSnapshotRows) { throw new TypeError('Invalid snapshot row limit'); }
    const success = [{request_range:{key:encode(`${root}/head`)}},prefixRange(`${root}/segments`,limit),
        prefixRange(`${root}/annotations`,limit)];
    const result = await call('/v3/kv/txn',{compare:[],success,failure:[]});
    if (result.succeeded !== true || result.responses?.length !== 3 || !/^[1-9]\d*$/u.test(result.header?.revision ?? '')) {
        throw new Error('Invalid canonical snapshot read transaction');
    }
    const [[head],segments,markup] = result.responses.map(response => { return completeRows(response,limit); });
    if (!head || !Number.isSafeInteger(head.revision) || head.revision < 1) {
        throw commandError('SNAPSHOT_TARGET_UNKNOWN','The target has no committed canonical position');
    }
    if (segments.length + markup.length > limit) {
        throw commandError('SNAPSHOT_CAPACITY','The segment quorum cannot return the complete bounded target');
    }
    return {position:head.revision,segments,markup};
}
