/** Serialize journal delivery and certified snapshot replacement on the same target cursor. */
export async function lockArchiveTarget(client,targetId) {
    await client.query(`INSERT INTO segment_state_archive_cursors(target_id,position) VALUES($1,0)
        ON CONFLICT (target_id) DO NOTHING`,[targetId]);
    const {rows:[cursor]} = await client.query(`SELECT position,snapshot_position,snapshot_source,snapshot_digest
        FROM segment_state_archive_cursors WHERE target_id=$1 FOR UPDATE`,[targetId]);
    const {snapshot_position:snapshotPosition,snapshot_source:sourceId,snapshot_digest:digest} = cursor;
    return {position:Number(cursor.position),snapshotPosition:Number(snapshotPosition ?? 0),sourceId,digest};
}

export default async function segmentArchiveTransaction(pool,apply) {
    const client = await pool.connect();
    let connectionError;
    try {
        await client.query('BEGIN');
        const result = await apply(client);
        await client.query('COMMIT');
        return result;
    } catch (error) {
        await client.query('ROLLBACK').catch(rollbackError => { connectionError = rollbackError; });
        throw error;
    } finally { client.release(connectionError); }
}
