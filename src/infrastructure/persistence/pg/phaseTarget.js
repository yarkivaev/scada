import { uniquePhase } from '../../../domain/segment/phaseReference.js';

/** An operator write may follow a moved interval only when there is one compatible target. */
export async function phaseAtRange(client, machine, reference) {
    const {start_time, end_time, name} = reference;
    const {rows} = await client.query(`SELECT kind,name,start_time,end_time,duration,options,tags,properties
        FROM segments WHERE machine=$1 AND kind='phase' AND start_time <= $3 AND end_time >= $2
          AND ($4::text IS NULL OR name=$4) ORDER BY start_time`,[machine,start_time,end_time,name ?? null]);
    return uniquePhase(rows,reference);
}
