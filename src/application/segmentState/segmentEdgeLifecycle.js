import periodicReconciliation from '../control/periodicReconciliation.js';
import compositeLifecycle from '../runtime/compositeLifecycle.js';
import targetLeadership from './targetLeadership.js';
import { commandError } from './segmentCommand.js';

function commandTarget(authority, targetId, writerFor) {
    return {
        readTarget() { return authority.readTarget(targetId); },
        readSegment(segmentId) { return authority.readSegment(targetId,segmentId); },
        readReceipt(commandId) { return authority.readReceipt(targetId,commandId); },
        async commit(command) {
            if (command?.targetId !== targetId || command.markup?.length) {
                throw commandError('COMMAND_TARGET_NOT_ASSIGNED','The legacy input may submit phase commands for its assigned target only');
            }
            const writer = writerFor(targetId);
            if (!writer) { throw commandError('WRITER_REQUIRED','No active writer for the target'); }
            return await authority.commit(command,{writer});
        }
    };
}

function subscribe(state,settings) {
    const {spec,context,ports,authority,leadership} = settings;
    const {targetId,command,legacy} = spec;
    const activation = {};
    function writerFor(id) {
        return id === targetId && state.input === activation && !context.signal.aborted ? leadership.token() : null;
    }
    const receiver = ports.transports.command({...command,targetId,authority,writerFor,
        quarantine(record) { return ports.quarantine({targetId,role:'command',record},context); }});
    const inputs = legacy ? [ports.legacyIngress({targetId,settings:legacy,context,writerFor,
        commandDestination:command.destination,authority:commandTarget(authority,targetId,writerFor)})] : [];
    Object.assign(activation,{lifecycle:compositeLifecycle({outputs:[receiver],inputs}),receiver});
    state.input = activation;
    return activation.lifecycle.start();
}

function detach(state) {
    const {input} = state;
    state.input = null;
    return input?.lifecycle.stop();
}

function report(context,ready,error) {
    context.report({state:ready ? 'running' : 'degraded',read:ready,reason:error?.code ?? error?.name});
}

async function reconcile(state,settings) {
    const {context,leadership,store,spec} = settings;
    try {
        const token = await leadership.refresh();
        if (state.closed || context.signal.aborted) { return; }
        if (!token) {
            await detach(state);
            await store.readTarget(spec.targetId);
            report(context,true);
            return;
        }
        if (!state.input) { await subscribe(state,settings); }
        report(context,state.input?.receiver.health().state === 'running');
    } catch (error) {
        await detach(state);
        report(context,false,error);
    }
}

async function stopParts(parts) {
    const results = await Promise.allSettled(parts.map(part => { return Promise.resolve().then(part); }));
    const failures = results.filter(result => { return result.status === 'rejected'; });
    if (failures.length) { throw new AggregateError(failures.map(item => { return item.reason; }),'Segment target cleanup failed'); }
}

/** Edge transport ownership follows a recovered, locally fenced writer. */
export default function segmentEdgeLifecycle(spec,context,ports,{store,authority}) {
    const {targetId,journal} = spec;
    const state = {input:null,closed:false,renewal:null,relay:null};
    const leadership = targetLeadership({store,targetId,recoveryTimeoutMs:ports.recoveryTimeoutMs,
        recover(head,options) { return ports.recover(targetId,head,{...options,context}); }});
    const publisher = ports.transports.journal({...journal,store});
    const settings = {spec,context,ports,store,authority,leadership};
    function onError(error) { report(context,false,error); }
    function publish() {
        if (!state.closed && publisher.active()) { return publisher.drain(targetId,ports.drainLimit); }
        return undefined;
    }
    return {
        authority,
        writer() { return !state.closed && state.input && !context.signal.aborted ? leadership.token() : null; },
        async start() {
            state.renewal = periodicReconciliation(() => { return reconcile(state,settings); },{intervalMs:ports.refreshMs,onError});
            const opening = Promise.resolve().then(() => { return publisher.start(); }).catch(onError);
            await Promise.all([state.renewal.tick(),opening]);
            if (!state.closed && !context.signal.aborted) {
                state.relay = periodicReconciliation(publish,{intervalMs:ports.relayMs,onError});
                await state.relay.tick();
            }
        },
        stop() {
            state.closed = true;
            return stopParts([() => { return detach(state); },() => { return leadership.stop(); },
                () => { return publisher.stop(); },() => { return state.renewal?.stop(); },() => { return state.relay?.stop(); }]);
        }
    };
}
