import { decodeSegmentBody } from '../../infrastructure/ingest/codecs/segmentCodec.js';
import { segmentRecipient } from '../../infrastructure/ingest/pipelines/segmentPipeline.js';

/**
 * Apply one decoded broker body in the caller's transaction, alongside its
 * Stream checkpoint. The caller selects the machine and schema before applying
 * the record. Never let a sink open another connection outside that scope.
 */
export default function segmentProjection(postgres, policy = {}) {
    const isolated = {
        query() { throw new Error('Segment projection requires the supplied transaction'); },
        connect() { throw new Error('Segment projection cannot open a nested connection'); }
    };
    const { dispatch } = segmentRecipient(postgres, isolated, policy);
    return async function project(client, machine, body) {
        if (!client || typeof client.query !== 'function' || typeof machine !== 'string' || !machine) {
            throw new TypeError('Expected segment transaction and machine');
        }
        const record = decodeSegmentBody(body);
        if (record.machine !== machine) { throw new Error('Segment projection machine mismatch'); }
        const transaction = { query(...args) { return client.query(...args); } };
        await dispatch.acceptMany([record], transaction);
    };
}
