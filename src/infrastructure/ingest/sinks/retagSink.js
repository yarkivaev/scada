import { phaseAtRange } from '../../persistence/pg/phaseTarget.js';
import { serialSegmentTransaction } from '../../persistence/pg/segmentWriteFence.js';
import processingErrorLog from '../processingErrorLog.js';

async function retag(client, record, needsLock = false) {
    const {machine,tags,properties,options,resolved} = record;
    const opts = options ?? null;
    const flag = typeof resolved === 'boolean' ? resolved : true;
    const bounded = record.end_time !== undefined && record.name !== undefined;
    if (needsLock && bounded) {
        await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))',[`history:${machine}`]);
    }
    const target = bounded ? await phaseAtRange(client,machine,record) : record;
    await client.query(
        "UPDATE segments SET tags = $1, properties = $2, options = $3, resolved = $4 WHERE machine = $5 AND start_time = $6 AND kind='phase'",
        [tags,properties,opts,flag,machine,target.start_time]);
}

/**
 * Sink for applying operator-assigned tags to an existing segment row.
 *
 * Executes a targeted UPDATE that sets tags, properties, clears options,
 * and marks the segment as resolved. Does not touch name, duration, or
 * timestamps, preserving the segment's structural identity.
 *
 * @example
 *   const pool = new pg.Pool({ connectionString: url });
 *   const sink = retagSink(pool);
 *   sink.accept({ machine: 'm2', start_time: '2024-01-01T00:00:00.000Z',
 *                 tags: '["needs_review"]', properties: '{}' });
 *
 * @param {object} pool - pg Pool (or compatible) with query() method
 * @returns {object} Sink with accept() method
 */
export default function retagSink(pool) {
    if (!pool || typeof pool.query !== 'function') {
        throw new Error('Pool must have a query() method');
    }
    return {
        /**
         * Resolves a bounded phase reference before applying tags and properties.
         *
         * @param {object} record - Record with machine, start_time, tags, properties
         */
        async accept(record, transaction) {
            const {machine,start_time:startTime,tags,properties} = record;
            try {
                if (!transaction && typeof pool.connect === 'function' && record.end_time !== undefined) {
                    await serialSegmentTransaction(pool,machine,client => { return retag(client,record); });
                } else {
                    await retag(transaction || pool,record,Boolean(transaction));
                }
            } catch (error) {
                processingErrorLog('retag_sink_update', error, { machine, startTime, tags, properties });
                throw error;
            }
        }
    };
}
