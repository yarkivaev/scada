import applyCoveredReplicaPhases from '../../persistence/pg/applyCoveredReplicaPhases.js';
import { notifyPhaseChange } from '../../persistence/pg/phaseChanges.js';
import { lockPhaseCorrection, phaseCorrectionConflict } from '../../persistence/pg/phaseCorrection.js';
import applyTimelineReplica from '../../persistence/pg/timelineReplica.js';
import { phaseAnchorValid } from './contiguousPhases.js';

async function applyReplicaSet(client, record, settings) {
    await lockPhaseCorrection(client);
    const applied = record.phaseCoverage ? await applyCoveredReplicaPhases(client,record,settings.computedProperties) :
        await record.timelineChanges.reduce(async (prior,change) => {
            const changed = await prior;
            return await applyTimelineReplica(client,record.machine,change) || changed;
        },Promise.resolve(false));
    const anchor = settings.phaseAnchors?.get(record.machine);
    if (anchor && !await phaseAnchorValid(client,record.machine,anchor)) { throw phaseCorrectionConflict(); }
    if (applied) { await notifyPhaseChange(client,record.machine); }
    return applied;
}

export default async function applyReplicaTimeline(client, record, settings) {
    const {timelineChange,timelineChanges,machine} = record;
    if (timelineChanges) { return applyReplicaSet(client,record,settings); }
    if (record.phaseCoverage) { return applyReplicaSet(client,{...record,timelineChanges:[timelineChange]},settings); }
    const applied = await applyTimelineReplica(client,machine,timelineChange);
    if (applied && timelineChange.row === null) { await notifyPhaseChange(client,machine); }
    return applied;
}
