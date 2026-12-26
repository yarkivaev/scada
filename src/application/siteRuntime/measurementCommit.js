import { gunzipSync, gzipSync } from 'node:zlib';
import { isDeepStrictEqual } from 'node:util';
import { telemetryReceipt } from '../../infrastructure/sync/telemetryBatch.js';

function requireValid(ok) {
    if (!ok) { throw new Error('Invalid telemetry journal'); }
}

export function packed(batch) {
    const raw = Buffer.from(JSON.stringify(batch));
    requireValid(batch.records.length <= 256 && raw.length <= 4190208);
    const body = gzipSync(raw, { level: 6 }).toString('base64');
    requireValid(body.length <= 4190208);
    return body;
}

export function committer(session) {
    return async function commitInterval(batch, signer, owner) {
        const targetId = `${batch.sourceId}/${batch.incarnation}`;
        const expected = telemetryReceipt(batch);
        const { result } = await session.submit(signer, { type: 'interval', targetId, owner, body: packed(batch) });
        if (!isDeepStrictEqual(result, expected)) { throw new Error('Telemetry interval lost ownership'); }
        return expected;
    };
}

export function unpack(entry) {
    const raw = gunzipSync(Buffer.from(entry.body, 'base64'), { maxOutputLength: 16777216 });
    return JSON.parse(raw.toString());
}
