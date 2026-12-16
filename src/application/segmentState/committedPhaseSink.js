import { decodeSegmentBody } from '../../infrastructure/ingest/codecs/segmentCodec.js';
import contiguousPhases, { phaseAnchors } from '../../infrastructure/ingest/sinks/contiguousPhases.js';
import fencedSegments from '../../infrastructure/ingest/sinks/fencedSegments.js';
import { serialSegmentTransaction, writeReceipt } from '../../infrastructure/persistence/pg/segmentWriteFence.js';

function requirePhase(ok) {
    if (!ok) { throw new Error('Unconfirmed phase transition'); }
}

function phases(input, anchors) {
    const record = decodeSegmentBody(input);
    requirePhase(record.committedOutputId && !record.timelineChange && !record.timelineChanges &&
        !record.fence && !record.processorOutput && anchors.has(record.machine) &&
        ['segment','phase-transition'].includes(record.type));
    const rows = record.type === 'segment' ? [record] : record.pieces;
    requirePhase(rows.at(-1).duration === 0 && rows.every(row => {
        return row.kind === 'phase' && row.machine === record.machine && !row.segmentId &&
            Date.parse(row.start_time) >= Date.parse(anchors.get(record.machine));
    }));
    return { record, rows };
}

async function requireTail(client, first, tracks, previous) {
    const {rows:[tail]} = await client.query(`SELECT start_time,end_time,duration FROM segments
        WHERE machine=$1 AND kind='phase' ORDER BY start_time DESC LIMIT 1 FOR UPDATE`, [first.machine]);
    requirePhase(tail && Number(tail.duration) === 0);
    const prior = tail.start_time.toISOString();
    const anchor = tracks.get(first.machine);
    const restart = prior === previous.get(first.machine) && tail.end_time.toISOString() === prior && prior < anchor &&
        first.start_time > anchor;
    requirePhase(prior === first.start_time || restart);
    const pending = await client.query('SELECT 1 FROM contiguous_phase_inbox WHERE machine=$1 LIMIT 1', [first.machine]);
    requirePhase(!pending.rowCount);
    return restart ? new Map([[first.machine,first.start_time]]) : tracks;
}

async function requireVisible(client, rows) {
    const result = await client.query(`SELECT start_time,end_time,name,duration FROM segments
        WHERE machine=$1 AND kind='phase' AND start_time >= $2 ORDER BY start_time LIMIT 129`,
    [rows[0].machine,rows[0].start_time]);
    requirePhase(result.rowCount === rows.length && result.rows.every((actual,index) => {
        const expected = rows[index];
        return actual.start_time.toISOString() === expected.start_time && actual.end_time.toISOString() === expected.end_time &&
            Number(actual.duration) === expected.duration && actual.name === expected.name;
    }));
}

// Accept only a continuation of the current visible tail. Out-of-order staging
// is useful for legacy streams but cannot count as a receipt on this port.
export default function committedPhaseSink(pool, { anchors, authorize, restartFrom = {} }) {
    const tracks = phaseAnchors(JSON.stringify(anchors));
    const previous = phaseAnchors(JSON.stringify(restartFrom));
    requirePhase(tracks.size && typeof authorize === 'function');
    const fallback = { accept() { throw new Error('Unexpected unanchored phase'); } };
    return function receive(input) {
        const { record, rows } = phases(input, tracks);
        const { machine, committedOutputId: id, body } = record;
        return serialSegmentTransaction(pool, machine, async client => {
            const prior = await writeReceipt(client, machine, id, body);
            if (prior) {
                requirePhase(prior.applied === true);
                return prior;
            }
            requirePhase(await authorize(client, machine, id) === true);
            const active = await requireTail(client, rows[0], tracks, previous);
            const { dispatch } = fencedSegments(pool, contiguousPhases(pool, active, fallback),
                { acceptReplicaSegments: true, phaseAnchors: active });
            const result = await dispatch.accept(record, client);
            requirePhase(result?.applied === true);
            await requireVisible(client, rows);
            return result;
        });
    };
}
