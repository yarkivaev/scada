import { isDeepStrictEqual } from 'node:util';
import { parseStreamOffset } from '../../../application/streamProcessing/streamCursor.js';

function position(row) {
    if (typeof row.eventId !== 'string' || !row.eventId) { throw new Error('INVALID_STREAM_CURSOR'); }
    return parseStreamOffset(row.offset);
}

async function cursor(db, { load, incarnation }, lock = false) {
    const row = await load(db, lock);
    if (!row || row.incarnation !== incarnation) { throw new Error('STREAM_IDENTITY_CHANGED'); }
    if (row.offset === null && row.eventId === null) { return null; }
    position(row);
    return row;
}

async function advance(db, settings, after, row, project) {
    const current = await cursor(db, settings, true);
    const offset = position(row);
    if (!isDeepStrictEqual(current, after) || row.incarnation !== settings.incarnation ||
        (after && offset <= position(after))) { throw new Error('STALE_STREAM_CURSOR'); }
    await project(db, row);
    if (await settings.save(db, row) !== 1) { throw new Error('MISSING_STREAM_CURSOR'); }
}

async function commit(settings, after, row, project) {
    const db = await settings.pool.connect();
    let failure;
    try {
        await db.query('BEGIN');
        await advance(db, settings, after, row, project);
        await db.query('COMMIT');
    } catch (error) {
        try { await db.query('ROLLBACK'); } catch (damaged) { failure = damaged; }
        throw error;
    } finally { db.release(failure); }
}

/** load(client, true) must lock the saved cursor. save(client, row) returns the
 * affected row count. Projection and cursor commit before the broker ack. */
export default async function pgStreamProjection(settings, project) {
    const { pool, replay, stream, incarnation, url, signal, brokerTLS } = settings;
    const db = await pool.connect();
    let after;
    try { after = await cursor(db, settings); } finally { db.release(); }
    const state = { after };
    return replay({ url, stream, incarnation, tls: brokerTLS }, { after, signal, async apply(row) {
        const prior = state.after;
        await commit(settings, prior, row, project);
        if (state.after !== prior) { throw new Error('CONCURRENT_STREAM_APPLY'); }
        state.after = { incarnation, offset: row.offset, eventId: row.eventId };
        return false;
    } });
}
