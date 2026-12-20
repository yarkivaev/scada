import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { controlClient } from '../../src/application/control/index.js';
import { etcdSegmentStore, segmentAuthority, canonicalTimelineRead } from '../../src/application/segmentState/index.js';

const targetId = 'oven/phase';
const call = controlClient({endpoints:[process.env.ETCD_TEST_URL],timeoutMs:10000});
const prefix = `/index-test/${randomUUID()}`;
const store = etcdSegmentStore(call,{prefix,indexed:true,ttl:120});
const authority = segmentAuthority(store);
const writer = await store.claimTarget(targetId);
const read = canonicalTimelineRead({archive:store,targetId});
try {
    const ids = [];
    for (let batch=0;batch<160;batch+=1) {
        const segments = Array.from({length:32},(_unused,index) => {
            const start = batch*32 + index;
            return {start,end:start+1,state:'on',data:{properties:{note:'x'.repeat(900)}}};
        });
        // eslint-disable-next-line no-await-in-loop
        const result = await authority.commit({targetId,commandId:String(batch),expectedRevision:batch,segments},{writer});
        ids.push(...result.segmentIds);
    }
    const rows = await read.list({from:0,to:5120});
    assert.deepEqual(rows.map(row => { return row.segmentId; }),ids);
    assert.equal(rows[0].targetRevision,160);
    assert.equal((await read.latest())[0].segmentId,ids.at(-1));
    assert.equal((await read.rowById(ids[16])).start_time.getTime(),16);
    const markup = await store.claimMarkup();
    await authority.commit({targetId,commandId:'label',expectedRevision:160,
        markup:[{segmentId:ids[16],expectedSegmentRevision:1,start:16,end:17,value:'note'}]}, {writer,markup});
    assert.deepEqual((await read.rowById(ids[16])).tags,['note']);
    await store.release(markup);
    process.stdout.write('Verified 5120 indexed segments, ordering, point reads and markup without PostgreSQL');
} finally {
    await store.release(writer);
}
