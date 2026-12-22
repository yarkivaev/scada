import { serialSegmentTransaction } from '../../persistence/pg/segmentWriteFence.js';

export default function applyBrokerEvent(pool, { stream, machine, event }, apply) {
    if (!event) { return apply(pool); }
    const { id, fingerprint } = event;
    return serialSegmentTransaction(pool, machine, async (client) => {
        const key = [stream, id];
        const claimed = await client.query(
            'INSERT INTO broker_event_receipts (stream, event_id, fingerprint) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
            [...key, fingerprint]);
        if (claimed.rowCount === 1) {
            await apply(client);
            return;
        }
        const existing = await client.query('SELECT fingerprint FROM broker_event_receipts WHERE stream=$1 AND event_id=$2', key);
        if (existing.rows[0]?.fingerprint !== fingerprint) { throw new Error('Event ID conflict'); }
    });
}
