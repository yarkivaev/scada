import { z } from 'zod';
import { jsonDigest } from '../../replication/canonicalJSON.js';
import segmentArchiveTimeline from './segmentArchiveTimeline.js';

const id = z.string().min(1);
const timestamp = z.number().int();
const version = z.number().int().positive();

const committedEvent = z.strictObject({
    targetId:id,
    position:version,
    commandId:id,
    segments:z.array(z.strictObject({segmentId:id,revision:version,start:timestamp,end:timestamp.nullable(),
        state:z.string(),predecessorIds:z.array(id),retired:z.boolean(),data:z.json().optional()})),
    markup:z.array(z.strictObject({annotationId:id,revision:version,segmentId:id,start:timestamp,end:timestamp,
        value:z.string().nullable(),data:z.json().optional()}))
});

function archiveError(code,message) {
    return Object.assign(new Error(message),{code});
}

async function lockCursor(client,targetId) {
    await client.query(`INSERT INTO segment_state_archive_cursors(target_id,position) VALUES($1,0)
        ON CONFLICT (target_id) DO NOTHING`,[targetId]);
    const {rows:[cursor]} = await client.query(`SELECT position FROM segment_state_archive_cursors
        WHERE target_id=$1 FOR UPDATE`,[targetId]);
    return Number(cursor.position);
}

async function verifyReplay(client,{targetId,position},fingerprint) {
    const {rows:[prior]} = await client.query(`SELECT fingerprint FROM segment_state_archive_journal
        WHERE target_id=$1 AND position=$2`,[targetId,position]);
    if (prior?.fingerprint !== fingerprint) {
        throw archiveError('ARCHIVE_EVENT_CONFLICT','Canonical event differs from the stored journal entry');
    }
}

async function storeDelivery(client,event,fingerprint) {
    const {targetId,position,commandId} = event;
    const {rowCount} = await client.query(`INSERT INTO segment_state_archive_inbox(target_id,position,command_id,fingerprint,event)
        SELECT $1,$2,$3,$4,$5::jsonb WHERE NOT EXISTS (
            SELECT FROM segment_state_archive_journal WHERE target_id=$1 AND command_id=$3
        ) ON CONFLICT DO NOTHING`,[targetId,position,commandId,fingerprint,JSON.stringify(event)]);
    if (rowCount === 1) { return null; }
    const {rows:[pending]} = await client.query(`SELECT fingerprint,projection_error FROM segment_state_archive_inbox
        WHERE target_id=$1 AND position=$2`,[targetId,position]);
    if (pending?.fingerprint !== fingerprint) {
        throw archiveError('ARCHIVE_EVENT_CONFLICT','Canonical delivery conflicts with an accepted event');
    }
    return pending;
}

async function journalEvent(client,event,fingerprint) {
    const {targetId,position,commandId} = event;
    const {rowCount} = await client.query(`INSERT INTO segment_state_archive_journal(target_id,position,command_id,fingerprint,event)
        VALUES($1,$2,$3,$4,$5::jsonb) ON CONFLICT DO NOTHING`,[targetId,position,commandId,fingerprint,JSON.stringify(event)]);
    if (rowCount !== 1) { throw archiveError('ARCHIVE_EVENT_CONFLICT','Canonical command already exists in the journal'); }
}

async function writeSegments(client,targetId,segments) {
    if (!segments.length) { return; }
    await client.query(`INSERT INTO segment_state_archive_segments(target_id,segment_id,start_time,end_time,retired,document)
        SELECT $1,document->>'segmentId',(document->>'start')::bigint,(document->>'end')::bigint,
            (document->>'retired')::boolean,document
        FROM jsonb_array_elements($2::jsonb) AS segments(document)
        ON CONFLICT (target_id,segment_id) DO UPDATE SET start_time=EXCLUDED.start_time,end_time=EXCLUDED.end_time,
            retired=EXCLUDED.retired,document=EXCLUDED.document`,[targetId,JSON.stringify(segments)]);
}

async function writeMarkup(client,targetId,markup) {
    if (!markup.length) { return; }
    await client.query(`INSERT INTO segment_state_archive_markup(target_id,annotation_id,segment_id,document)
        SELECT $1,document->>'annotationId',document->>'segmentId',document
        FROM jsonb_array_elements($2::jsonb) AS markup(document)
        ON CONFLICT (target_id,annotation_id) DO UPDATE SET segment_id=EXCLUDED.segment_id,document=EXCLUDED.document`,
    [targetId,JSON.stringify(markup)]);
}

async function applyEvent(client,event,fingerprint) {
    const {targetId,segments,markup} = event;
    await journalEvent(client,event,fingerprint);
    await writeSegments(client,targetId,segments);
    await writeMarkup(client,targetId,markup);
}

function projectionDiagnostic(error) {
    if (error.code === '23503' && error.table === 'segment_state_archive_markup') { return 'ARCHIVE_MARKUP_SEGMENT_MISSING'; }
    if (error.code === '23514' && error.table === 'segment_state_archive_segments') { return 'ARCHIVE_SEGMENT_RANGE_INVALID'; }
    return null;
}

async function projectBufferedDelivery(client,{event,fingerprint,projection_error:existingDiagnostic}) {
    if (existingDiagnostic) { return existingDiagnostic; }
    await client.query('SAVEPOINT buffered_archive_delivery');
    let diagnostic = null;
    try { await applyEvent(client,event,fingerprint); }
    catch (error) {
        diagnostic = projectionDiagnostic(error);
        if (!diagnostic) { throw error; }
        await client.query('ROLLBACK TO SAVEPOINT buffered_archive_delivery');
        await client.query('UPDATE segment_state_archive_inbox SET projection_error=$3 WHERE target_id=$1 AND position=$2',
            [event.targetId,event.position,diagnostic]);
    }
    await client.query('RELEASE SAVEPOINT buffered_archive_delivery');
    return diagnostic;
}

async function projectDeliveries(client,event,fingerprint,buffered) {
    const {targetId,position} = event;
    const firstError = buffered && await projectBufferedDelivery(client,{event,...buffered});
    if (firstError) { return {position:position-1,blocked:{position,code:firstError}}; }
    if (!buffered) { await applyEvent(client,event,fingerprint); }
    // After the first missing position, every later position exceeds its consecutive ordinal.
    const {rows} = await client.query(`SELECT event,fingerprint,projection_error FROM (
        SELECT position,event,fingerprint,projection_error,row_number() OVER (ORDER BY position) AS ordinal
        FROM segment_state_archive_inbox WHERE target_id=$1 AND position > $2
    ) pending WHERE position=$2::bigint + ordinal ORDER BY position`,[targetId,position]);
    const progress = await rows.reduce(async (prior,delivery) => {
        const state = await prior;
        if (state.blocked) { return state; }
        const code = await projectBufferedDelivery(client,delivery);
        const next = delivery.event.position;
        return code ? {...state,blocked:{position:next,code}} : {position:next};
    },Promise.resolve({position}));
    await client.query('UPDATE segment_state_archive_cursors SET position=$2 WHERE target_id=$1',[targetId,progress.position]);
    await client.query('DELETE FROM segment_state_archive_inbox WHERE target_id=$1 AND position <= $2',[targetId,progress.position]);
    return progress;
}

async function acceptDelivery(client,event,fingerprint,strict) {
    const {targetId,position} = event;
    const current = await lockCursor(client,targetId);
    if (position <= current) {
        await verifyReplay(client,event,fingerprint);
        return {position:current,duplicate:true,applied:false};
    }
    if (strict && position !== current + 1) {
        throw archiveError('ARCHIVE_POSITION_GAP',`Expected canonical position ${current + 1}, received ${position}`);
    }
    const buffered = await storeDelivery(client,event,fingerprint);
    const duplicate = Boolean(buffered);
    if (position !== current + 1) { return {position:current,duplicate,applied:false}; }
    const progress = await projectDeliveries(client,event,fingerprint,buffered);
    return {...progress,duplicate,applied:progress.position >= position};
}

async function recordDelivery(pool,input,strict) {
    const event = committedEvent.parse(input);
    const fingerprint = jsonDigest(event);
    const client = await pool.connect();
    let connectionError;
    try {
        await client.query('BEGIN');
        const result = await acceptDelivery(client,event,fingerprint,strict);
        await client.query('COMMIT');
        return result;
    } catch (error) {
        await client.query('ROLLBACK').catch(rollbackError => { connectionError = rollbackError; });
        throw error;
    } finally { client.release(connectionError); }
}

async function readContext(pool,targetId,{from,to}) {
    if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to) {
        throw new RangeError('Archive reads require increasing integer epoch bounds');
    }
    const {rows:[context]} = await pool.query(`SELECT
        coalesce((SELECT position FROM segment_state_archive_cursors WHERE target_id=$1),0) AS position,
        coalesce((SELECT jsonb_agg(document ORDER BY start_time,segment_id) FROM segment_state_archive_segments
            WHERE target_id=$1 AND NOT retired AND start_time < $3 AND (end_time IS NULL OR end_time > $2)), '[]'::jsonb)
            AS segments`,[targetId,from,to]);
    return {position:Number(context.position),segments:context.segments};
}

/** Projects one contiguous journal per target while retaining the original event and retired identities. */
export default function segmentStateArchive(pool) {
    return {
        async position(targetId) {
            const {rows:[cursor]} = await pool.query('SELECT position FROM segment_state_archive_cursors WHERE target_id=$1',[targetId]);
            return Number(cursor?.position ?? 0);
        },
        async apply(input) {
            const {applied} = await recordDelivery(pool,input,true);
            return applied;
        },
        /** Reports a buffered position that requires reconciliation with its immutable event retained. */
        async receive(input) {
            const {position,duplicate,blocked} = await recordDelivery(pool,input,false);
            return {position,duplicate,...(blocked && {blocked})};
        },
        async readSegment(targetId,segmentId) {
            const {rows:[segment]} = await pool.query(`SELECT document FROM segment_state_archive_segments
                WHERE target_id=$1 AND segment_id=$2`,[targetId,segmentId]);
            return segment?.document ?? null;
        },
        async listSegments(targetId,{from,to}) {
            const {segments} = await readContext(pool,targetId,{from,to});
            return segments;
        },
        context(targetId,range) {
            return readContext(pool,targetId,range);
        },
        timelineSnapshot(targetId,range) {
            return segmentArchiveTimeline(pool,targetId,range);
        }
    };
}
