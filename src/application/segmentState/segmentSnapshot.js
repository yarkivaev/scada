import { createPrivateKey, createPublicKey, KeyObject, sign, verify } from 'node:crypto';
import { z } from 'zod';
import { canonicalJSON } from '../../infrastructure/replication/canonicalJSON.js';
import { commandError } from './segmentCommand.js';

export const maxSnapshotRows = 4096;
const maxSnapshotBytes = 4 * 1024 * 1024;
const id = z.string().min(1).max(240);
const integer = z.number().int();
const position = integer.positive();

const segment = z.strictObject({segmentId:id,revision:position,start:integer,end:integer.nullable(),
    state:z.string().min(1).max(160),predecessorIds:z.array(id).max(32),retired:z.boolean(),data:z.json().optional()})
    .refine(row => { return row.end === null || row.end > row.start; });
const annotation = z.strictObject({annotationId:id,segmentId:id,revision:position,start:integer,end:integer,
    field:id.optional(),value:z.string().max(160).nullable(),data:z.json().optional()}).refine(row => { return row.end > row.start; });
const complete = z.strictObject({version:z.literal(1),coverage:z.literal('full-target'),sourceId:id,targetId:id,position,
    segments:z.array(segment).max(maxSnapshotRows),markup:z.array(annotation).max(maxSnapshotRows)});
const envelope = z.strictObject({payload:complete,signature:z.string().regex(/^[A-Za-z0-9_-]{86}$/u)});

function checkedKey(key,type) {
    const from = type === 'private' ? createPrivateKey : createPublicKey;
    const normalized = key instanceof KeyObject ? key : from(key);
    if (normalized.type !== type || normalized.asymmetricKeyType !== 'ed25519') {
        throw new TypeError('The canonical snapshot requires an Ed25519 signing key');
    }
    return normalized;
}

function linked(payload,limit = maxSnapshotRows) {
    const {segments,markup} = payload;
    if (segments.length + markup.length > limit) {
        throw commandError('SNAPSHOT_CAPACITY','The full canonical target exceeds the snapshot row limit');
    }
    const known = new Map(segments.map(row => { return [row.segmentId,row]; }));
    if (known.size !== segments.length || new Set(markup.map(row => { return row.annotationId; })).size !== markup.length ||
        markup.some(row => { return !known.has(row.segmentId); }) || segments.some(row => {
            return row.predecessorIds.some(previous => { return previous === row.segmentId || !known.get(previous)?.retired; });
        })) {
        throw commandError('SNAPSHOT_INCOMPLETE','The snapshot omits required identities or contains conflicting rows');
    }
}

function content(payload) {
    const bytes = Buffer.from(canonicalJSON(payload));
    if (bytes.length > maxSnapshotBytes) { throw commandError('SNAPSHOT_CAPACITY','The canonical snapshot exceeds the byte limit'); }
    return bytes;
}

/** Sign only an authoritative, coherent full target read, including retired segments and deleted markup. */
export function exportSegmentSnapshot({store,sourceId,privateKey,limit = maxSnapshotRows}) {
    id.parse(sourceId);
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > maxSnapshotRows) { throw new TypeError('Invalid snapshot row limit'); }
    const key = checkedKey(privateKey,'private');
    return async function snapshot(targetId) {
        const data = await store.readSnapshot(id.parse(targetId),{limit});
        const payload = complete.parse({...data,version:1,coverage:'full-target',sourceId,targetId});
        linked(payload,limit);
        return {payload,signature:sign(null,content(payload),key).toString('base64url')};
    };
}

/** Verify the configured origin, target, full-target certification and requested recovery floor. */
export function verifySegmentSnapshot(input,{sourceId,targetId,publicKey,minimumPosition}) {
    const {payload,signature} = envelope.parse(input);
    if (payload.sourceId !== sourceId || payload.targetId !== targetId) {
        throw commandError('SNAPSHOT_SOURCE_MISMATCH','The snapshot does not belong to the expected source and target');
    }
    if (!verify(null,content(payload),checkedKey(publicKey,'public'),Buffer.from(signature,'base64url'))) {
        throw commandError('SNAPSHOT_UNTRUSTED','The canonical snapshot signature could not be verified');
    }
    if (payload.position < position.parse(minimumPosition)) {
        throw commandError('SNAPSHOT_INSUFFICIENT_POSITION','The snapshot does not cover the requested journal position');
    }
    linked(payload);
    return payload;
}
