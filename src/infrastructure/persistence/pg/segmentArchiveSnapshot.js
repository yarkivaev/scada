import { commandError } from '../../../application/segmentState/segmentCommand.js';
import { verifySegmentSnapshot } from '../../../application/segmentState/segmentSnapshot.js';
import { jsonDigest } from '../../replication/canonicalJSON.js';
import segmentArchiveTransaction, { lockArchiveTarget } from './segmentArchiveTransaction.js';

async function retainKnownIdentities(client,{targetId,segments,markup}) {
    const {rows:[proof]} = await client.query(`WITH phases AS (
        SELECT document FROM jsonb_array_elements($2::jsonb) AS incoming(document)
    ), annotations AS (
        SELECT document FROM jsonb_array_elements($3::jsonb) AS incoming(document)
    ) SELECT EXISTS (
        SELECT 1 FROM segment_state_archive_segments known
        WHERE known.target_id=$1 AND NOT EXISTS (
            SELECT 1 FROM phases proposed WHERE proposed.document->>'segmentId'=known.segment_id
                AND (NOT known.retired OR (proposed.document->>'retired')::boolean)
                AND proposed.document->>'state'=known.document->>'state'
                AND proposed.document->'predecessorIds'=known.document->'predecessorIds'
                AND ((proposed.document->>'revision')::bigint > (known.document->>'revision')::bigint OR proposed.document=known.document)
        ) UNION ALL
        SELECT 1 FROM segment_state_archive_markup known
        WHERE known.target_id=$1 AND NOT EXISTS (
            SELECT 1 FROM annotations proposed WHERE proposed.document->>'annotationId'=known.annotation_id
                AND proposed.document->>'segmentId'=known.segment_id
                AND ((proposed.document->>'revision')::bigint > (known.document->>'revision')::bigint OR proposed.document=known.document)
        )
    ) AS incompatible`,[targetId,JSON.stringify(segments),JSON.stringify(markup)]);
    if (proof.incompatible) {
        throw commandError('SNAPSHOT_IDENTITY_LOST','The snapshot omits or regresses a known canonical identity');
    }
}

function checkFrontier(current,snapshot,digest) {
    if (current.sourceId && current.sourceId !== snapshot.sourceId) {
        throw commandError('SNAPSHOT_SOURCE_MISMATCH','The archive target is already pinned to a different snapshot source');
    }
    if (current.snapshotPosition === snapshot.position && current.digest !== digest) {
        throw commandError('SNAPSHOT_CONFLICT','The snapshot differs from the certificate already installed at this position');
    }
}

async function install(client,snapshot,digest,{writeSegments,writeMarkup,projectDeliveries}) {
    const {targetId,position,sourceId,segments,markup} = snapshot;
    const current = await lockArchiveTarget(client,targetId);
    checkFrontier(current,snapshot,digest);
    if (position <= current.position) { return {status:'stale',position:current.position}; }
    await retainKnownIdentities(client,snapshot);
    await writeSegments(client,targetId,segments);
    await writeMarkup(client,targetId,markup);
    await client.query(`UPDATE segment_state_archive_cursors SET position=$2,snapshot_position=$2,
        snapshot_source=$3,snapshot_digest=$4 WHERE target_id=$1`,[targetId,position,sourceId,digest]);
    await client.query('DELETE FROM segment_state_archive_inbox WHERE target_id=$1 AND position <= $2',[targetId,position]);
    const {rows:[next]} = await client.query(`SELECT event,fingerprint,projection_error FROM segment_state_archive_inbox
        WHERE target_id=$1 AND position=$2`,[targetId,position+1]);
    const progress = next ? await projectDeliveries(client,next.event,next.fingerprint,next) : {position};
    return {status:'installed',...progress};
}

/** The verified full-target certificate supersedes this target's missing projection, never the journal audit already retained. */
export default async function segmentArchiveSnapshot(pool,input,trust,projection) {
    const snapshot = verifySegmentSnapshot(input,trust);
    const digest = jsonDigest(snapshot);
    return await segmentArchiveTransaction(pool,client => { return install(client,snapshot,digest,projection); });
}
