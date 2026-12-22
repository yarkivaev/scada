import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import { jsonDigest } from '../replication/canonicalJSON.js';

const part=z.string().min(1).max(255).regex(/^[A-Za-z0-9_.:-]+$/u);
const index=z.int().nonnegative().refine(value=>{ return !Object.is(value,-0); });
const sample=z.strictObject({
    position:index,ordinal:index,
    topic:z.string().min(1).refine(value=>{ return Buffer.from(value).toString()===value; }),
    observedAtUs:index,
    valueBits:z.string().regex(/^[0-9a-f]{16}$/u).refine(bits=>{
        return bits.length===16 && /^[0-9a-f]{16}$/u.test(bits) && Number.isFinite(Buffer.from(bits,'hex').readDoubleBE());
    })
});
const schema=z.strictObject({
    sourceId:part,incarnation:part,previousLast:index.nullable(),first:index,last:index,
    batchId:z.string().min(1).max(255),records:z.array(sample).min(1)
});

// Positions can skip broker metadata or filtered messages. The source must never split a position.
// The receiver compares previousLast with its locked head after authenticating the sender.
function interval({records,previousLast,first,last}) {
    if (records[0].position!==first || records.at(-1).position!==last ||
        (previousLast!==null && first<=previousLast)) { throw new Error('INVALID_TELEMETRY_RANGE'); }
    let prior;
    for (const row of records) {
        const ordinal=prior?.position===row.position ? prior.ordinal+1 : 0;
        if (row.ordinal!==ordinal || (prior && row.position<prior.position)) {
            throw new Error('INVALID_TELEMETRY_SEQUENCE');
        }
        prior=row;
    }
}

export function telemetryBatch(input) {
    const batch=schema.parse(input);
    if (!isDeepStrictEqual(input,batch)) { throw new Error('LOSSY_TELEMETRY_BATCH'); }
    const {sourceId,incarnation,first,last,batchId}=batch;
    if (batchId!==`${sourceId}/${incarnation}/${first}-${last}`) { throw new Error('INVALID_TELEMETRY_ID'); }
    interval(batch);
    return batch;
}

export function telemetryReceipt(input) {
    const batch=telemetryBatch(input);
    return {batchId:batch.batchId,last:batch.last,digest:jsonDigest(batch)};
}
