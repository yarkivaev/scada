import { checkSplit, familyCover, loadFamily, replaceSplit, splitRows } from '../../domain/segment/splitFamily.js';

export function asPiece(piece) {
    return {
        start: new Date(piece.start),
        end: new Date(piece.end),
        tag: piece.tag || '',
        open: Boolean(piece.open)
    };
}

export default async function applyEdit({ client, row, body, audit, name, write, confirm, segments }) {
    const start = row.start_time;
    if (body.splits) {
        const ordered = checkSplit(familyCover(await loadFamily(client, name, start)), body.splits);
        const pieces = splitRows(name, ordered);
        await replaceSplit(client, {machine:name, origin:Number(start), pieces}, client);
        await write.respondSplit(start, body.splits.map(asPiece), audit);
    } else {
        const properties = { ...JSON.parse(row.properties || '{}'), ...body.properties };
        if (JSON.parse(row.properties || '{}')?.split_of !== properties.split_of) {
            throw new RangeError('Cannot change phase ancestry');
        }
        await confirm(client,{machine:name,start,tags:body.tags,properties,resolved:true},segments);
        await write.respond(start, body.tags, properties, audit);
    }
}
