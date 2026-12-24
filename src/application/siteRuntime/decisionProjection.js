import userDecisionCodec from '../../infrastructure/ingest/codecs/userDecisionCodec.js';
import { applyDecisionWithClient } from '../../infrastructure/ingest/sinks/decisionSegment.js';

async function claim(client, event) {
    if (!event) { return true; }
    const args = ['decisions', event.id, event.fingerprint];
    const result = await client.query(
        'INSERT INTO broker_event_receipts(stream,event_id,fingerprint) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING', args);
    if (result.rowCount === 1) { return true; }
    const { rows } = await client.query(
        'SELECT fingerprint FROM broker_event_receipts WHERE stream=$1 AND event_id=$2', args.slice(0, 2));
    if (rows[0]?.fingerprint !== event.fingerprint) { throw new Error('Event ID conflict'); }
    return false;
}

// The caller owns the transaction and serializes changes for the machine.
// A journal that already incorporates operator edits needs only the audit row.
export default async function decisionProjection(client, machine, payload, { auditOnly = false } = {}) {
    if (typeof payload !== 'string' || typeof auditOnly !== 'boolean') { throw new TypeError('Invalid decision'); }
    const codec = userDecisionCodec({
        async accept(record) {
            if (!machine || record.machine !== machine) { throw new Error('Decision projection machine mismatch'); }
            if (!await claim(client, record.event)) { return; }
            if (!auditOnly) {
                try { await applyDecisionWithClient(client, machine, record.startTime, payload); }
                catch (error) { if (!(error instanceof RangeError)) { throw error; } }
            }
            await client.query(
                'INSERT INTO user_decisions(machine,start_time,username,operator_id,decided_at,payload) VALUES ($1,$2,$3,$4,$5,$6)',
                [machine, record.startTime, record.username, record.operatorId ?? null, record.decidedAt, payload]);
        }
    });
    await codec.accept({ payload });
}
