import { correctionCoverage } from './phaseReplicaCoverage.js';
import { decodePhaseCoverage } from './timelineReplica.js';

export const historyReplicaProtocol = 'transactional-history-outbox-v2';

export function historyReplication(value) {
    if (!value || typeof value.exchange !== 'string' || !/^[\w.-]{1,255}$/u.test(value.exchange) ||
        (value.protocol !== undefined && value.protocol !== historyReplicaProtocol) ||
        typeof value.routingKey !== 'string' || Buffer.byteLength(value.routingKey) > 255 ||
        (value.epoch !== undefined && (!Number.isSafeInteger(value.epoch) || value.epoch < 1))) {
        throw new TypeError('Invalid history replication destination or epoch');
    }
    return value;
}

function metadata(value, expected) {
    try {
        const parsed = typeof value === 'string' ? JSON.parse(value) : value;
        if (Array.isArray(parsed)) {
            const strings = parsed.filter(item => { return typeof item === 'string'; });
            return expected === 'array' && strings.length ? strings : null;
        }
        if (expected !== 'object' || !parsed || typeof parsed !== 'object') { return null; }
        const entries = Object.entries(parsed).filter(([, item]) => { return typeof item === 'string'; });
        return entries.length ? Object.fromEntries(entries) : null;
    } catch { return null; }
}

function envelope({id, machine, segment, output_id: committedOutputId, epoch, origin}) {
    const row = segment.observedSingle ? segment.timelineChanges[0].row : segment;
    const {phaseCoverage} = segment;
    if (Array.isArray(row.timelineChanges)) {
        return JSON.stringify({type:'timeline-correction',machine,committedOutputId,timelineChanges:row.timelineChanges,phaseCoverage});
    }
    const deleted = !Object.hasOwn(row, 'name');
    const timelineChange = origin ? {
        origin, position: id, kind: row.kind, startTime: row.start_time, row: deleted ? null : row
    } : undefined;
    if (deleted) {
        return JSON.stringify({ type: 'segment-delete', machine, committedOutputId, timelineChange,
            ...(epoch !== null && { epoch: Number(epoch) }) });
    }
    const tags = metadata(row.tags, 'array');
    return JSON.stringify({
        type: 'segment', kind: row.kind ?? 'phase', machine, name: row.name,
        start: new Date(row.start_time).getTime(), end: new Date(row.end_time).getTime(),
        duration: row.duration ?? 0, status: row.duration ? 'completed' : 'pending', tags,
        options: metadata(row.options, 'array'), properties: metadata(row.properties, 'object'),
        ...(tags && { resolved: true }), ...(epoch !== null && { epoch: Number(epoch) }), committedOutputId, timelineChange, phaseCoverage
    });
}

export async function enableHistoryReplicaCapture(client, machine, fence, replication) {
    const { exchange, routingKey, epoch, protocol } = historyReplication(replication);
    if (fence.generation !== undefined && epoch !== fence.generation) {
        throw new TypeError('History replication epoch must match the writer generation');
    }
    const setting = JSON.stringify({ machine, outputId: fence.outputId, exchange, routingKey, epoch, protocol });
    await client.query("SELECT set_config('scada.history_replica',$1,true)", [setting]);
}

function confirmedCoverage({expected,pieces,observedSingle,sealedReplay},timelineChanges) {
    const coverage = sealedReplay ? undefined : correctionCoverage(expected,pieces);
    if (!coverage || timelineChanges.some(change => { return !change.origin; })) { return undefined; }
    if (observedSingle) {
        const [change] = timelineChanges;
        if (timelineChanges.length !== 1 || !change.row || coverage[0][0] !== Date.parse(change.row.start_time) ||
            coverage[0][1] !== Date.parse(change.row.end_time)) { return undefined; }
    }
    try { return decodePhaseCoverage(coverage,timelineChanges); }
    catch { return undefined; }
}

/** Repack only this output's trigger entries, while retaining each segment's monotonic position. */
export async function compactHistoryReplicaCorrection(client, correction, outputId) {
    const {machine,expected,pieces,observedSingle} = correction;
    const starts = [...new Set([...expected,...pieces].map(row => { return row.start_time; }))];
    const {rows} = await client.query(`SELECT id,origin,segment FROM history_replica_outbox
        WHERE machine=$1 AND output_id IN (
            SELECT 'history:' || encode(sha256(convert_to(jsonb_build_array(
                $2::text,'phase'::text,extract(epoch FROM start_time))::text,'UTF8')),'hex')
            FROM unnest($3::timestamptz[]) AS phases(start_time)
        ) ORDER BY id`,[machine,outputId,starts]);
    if (!rows.length) { return; }
    const timelineChanges = rows.map(({id,origin,segment}) => {
        return {origin,position:id,kind:segment.kind,startTime:segment.start_time,
            row:Object.hasOwn(segment,'name') ? segment : null};
    });
    const phaseCoverage = confirmedCoverage(correction,timelineChanges);
    if (observedSingle && !phaseCoverage) { return; }
    await client.query('UPDATE history_replica_outbox SET segment=$2::jsonb WHERE id=$1',
        [rows[0].id,JSON.stringify({timelineChanges,phaseCoverage,observedSingle})]);
    await client.query('DELETE FROM history_replica_outbox WHERE id = ANY($1::bigint[])',
        [rows.slice(1).map(row => { return row.id; })]);
}

async function deliver(client, row, publish, retryMs) {
    try {
        await publish({
            exchange: row.exchange, routingKey: row.routing_key, body: envelope(row),
            options: { persistent: true, mandatory: true, contentType: 'application/json' }
        });
    } catch (error) {
        // Commit only the retry schedule. A hard crash rolls it back and leaves the same payload.
        await client.query("UPDATE history_replica_outbox SET retry_at=clock_timestamp()+$2*interval '1 millisecond' WHERE id=$1",
            [row.id, retryMs]);
        return error;
    }
    await client.query('DELETE FROM history_replica_outbox WHERE id=$1', [row.id]);
    return null;
}

/** One broker confirm per transaction. A machine's later entries wait behind its head. */
export async function deliverHistoryReplica(pool, publish, retryMs = 1000) {
    const client = await pool.connect();
    let failure;
    let delivered;
    try {
        await client.query('BEGIN');
        const { rows: [row] } = await client.query(`SELECT queued.id,queued.machine,queued.exchange,queued.routing_key,queued.output_id,queued.epoch,queued.segment,queued.origin
            FROM history_replica_outbox queued WHERE queued.retry_at <= clock_timestamp()
            AND NOT EXISTS (SELECT 1 FROM history_replica_outbox prior WHERE prior.machine=queued.machine AND prior.id<queued.id)
            ORDER BY queued.id LIMIT 1 FOR UPDATE OF queued SKIP LOCKED`);
        failure = row ? await deliver(client, row, publish, retryMs) : null;
        delivered = Boolean(row);
        await client.query('COMMIT');
    } catch (error) {
        await client.query('ROLLBACK');
        throw error;
    } finally { client.release(); }
    return { found: delivered, error: failure };
}
