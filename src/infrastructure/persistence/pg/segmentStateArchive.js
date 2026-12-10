import { z } from 'zod';
import { jsonDigest } from '../../replication/canonicalJSON.js';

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
        value:z.string().nullable()}))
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
    return false;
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
    const {targetId,position,segments,markup} = event;
    const current = await lockCursor(client,targetId);
    if (position <= current) { return verifyReplay(client,event,fingerprint); }
    if (position !== current + 1) {
        throw archiveError('ARCHIVE_POSITION_GAP',`Expected canonical position ${current + 1}, received ${position}`);
    }
    await journalEvent(client,event,fingerprint);
    await writeSegments(client,targetId,segments);
    await writeMarkup(client,targetId,markup);
    await client.query('UPDATE segment_state_archive_cursors SET position=$2 WHERE target_id=$1',[targetId,position]);
    return true;
}

/** Projects one contiguous journal per target while retaining the original event and retired identities. */
export default function segmentStateArchive(pool) {
    return {
        async position(targetId) {
            const {rows:[cursor]} = await pool.query('SELECT position FROM segment_state_archive_cursors WHERE target_id=$1',[targetId]);
            return Number(cursor?.position ?? 0);
        },
        async apply(input) {
            const event = committedEvent.parse(input);
            const fingerprint = jsonDigest(event);
            const client = await pool.connect();
            let connectionError;
            try {
                await client.query('BEGIN');
                const applied = await applyEvent(client,event,fingerprint);
                await client.query('COMMIT');
                return applied;
            } catch (error) {
                await client.query('ROLLBACK').catch(rollbackError => { connectionError = rollbackError; });
                throw error;
            } finally { client.release(connectionError); }
        },
        async readSegment(targetId,segmentId) {
            const {rows:[segment]} = await pool.query(`SELECT document FROM segment_state_archive_segments
                WHERE target_id=$1 AND segment_id=$2`,[targetId,segmentId]);
            return segment?.document ?? null;
        },
        async listSegments(targetId,{from,to}) {
            if (!Number.isSafeInteger(from) || !Number.isSafeInteger(to) || from >= to) {
                throw new RangeError('Archive reads require increasing integer epoch bounds');
            }
            const {rows} = await pool.query(`SELECT document FROM segment_state_archive_segments
                WHERE target_id=$1 AND NOT retired AND start_time < $3 AND (end_time IS NULL OR end_time > $2)
                ORDER BY start_time,segment_id`,[targetId,from,to]);
            return rows.map(({document}) => { return document; });
        }
    };
}
