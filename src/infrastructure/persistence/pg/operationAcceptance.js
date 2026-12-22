import { operationAcceptance } from '../../sync/operationPacket.js';

// Provision once in a dedicated database or schema with a fixed, restricted search_path.
// Only the deployment role seeds heads and changes epochs, never a packet from the wire.
export const operationJournalDDL = `
CREATE TABLE operation_delivery_heads (
    source_id text PRIMARY KEY,
    domain text NOT NULL,
    incarnation text NOT NULL,
    epoch bigint NOT NULL CHECK (epoch BETWEEN 1 AND 9007199254740991),
    revision bigint NOT NULL CHECK (revision BETWEEN 0 AND 9007199254740991)
);
CREATE TABLE operation_delivery_journal (
    event_id text PRIMARY KEY,
    source_id text NOT NULL REFERENCES operation_delivery_heads,
    incarnation text NOT NULL,
    revision bigint NOT NULL CHECK (revision BETWEEN 1 AND 9007199254740991),
    command_id text NOT NULL,
    digest text NOT NULL,
    packet jsonb NOT NULL,
    UNIQUE (source_id, incarnation, revision),
    UNIQUE (source_id, incarnation, command_id)
);`;

function ports(db,project) {
    return {
        async lock(source) {
            const {rows:[row]} = await db.query(`SELECT source_id AS "sourceId",domain,incarnation,epoch,revision
                FROM operation_delivery_heads WHERE source_id=$1 FOR UPDATE`,[source]);
            return row && {...row,revision:Number(row.revision),epoch:Number(row.epoch)};
        },
        async receipt(eventId) {
            const {rows:[row]} = await db.query(`SELECT event_id AS "eventId",digest,revision
                FROM operation_delivery_journal WHERE event_id=$1`,[eventId]);
            return row && {...row,revision:Number(row.revision)};
        },
        async apply(packet,receipt) {
            const {sourceId,incarnation,revision,commandId,eventId} = packet;
            await db.query(`INSERT INTO operation_delivery_journal
                (event_id,source_id,incarnation,revision,command_id,digest,packet)
                VALUES($1,$2,$3,$4,$5,$6,$7)`,
            [eventId,sourceId,incarnation,revision,commandId,receipt.digest,JSON.stringify(packet)]);
            await project(db,packet);
            const result = await db.query(`UPDATE operation_delivery_heads SET revision=$1
                WHERE source_id=$2 AND incarnation=$3 AND revision=$4`,
            [revision,sourceId,incarnation,revision-1]);
            if (result.rowCount!==1) { throw new Error('OPERATION_FENCED'); }
        }
    };
}

/** project must use only the supplied client. All visible effects share this transaction. */
export function pgOperationAcceptance({pool,project}) {
    if (typeof project!=='function') { throw new TypeError('Operation projection required'); }
    return operationAcceptance({
        async transaction(action) {
            const db = await pool.connect();
            let damaged;
            try {
                await db.query('BEGIN');
                const result = await action(ports(db,project));
                await db.query('COMMIT');
                return result;
            } catch (error) {
                try { await db.query('ROLLBACK'); } catch (failure) { damaged=failure; }
                throw error;
            } finally { db.release(damaged); }
        }
    });
}
