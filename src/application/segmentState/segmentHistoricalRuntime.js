import compositeLifecycle from '../runtime/compositeLifecycle.js';
import { centralHistoricalWorker, edgeHistoricalWorker } from './historicalWorker.js';
import { parseHistoricalRequest } from './historicalWork.js';
import { commandError } from './segmentCommand.js';
import etcdHistoricalJobs from '../../infrastructure/persistence/etcd/historicalJobs.js';
import { historicalAdmissionRoutes, historicalHttpClient, historicalProposalRoutes } from '../../infrastructure/http/edge/segmentHistoricalHttp.js';

function jobScope({role,jobs,jobsCall,jobsPrefix},targets) {
    if (!jobs && typeof jobsCall !== 'function') { throw new TypeError('Canonical historical work requires durable jobs'); }
    const storage = jobs ?? etcdHistoricalJobs(jobsCall,{prefix:jobsPrefix ?? `/scada/segment-history-jobs/${role}`});
    return {
        read(...args) { return storage.read(...args); },
        register(...args) { return storage.register(...args); },
        update(...args) { return storage.update(...args); },
        async pending(route,options) {
            const result = await storage.pending(route,options);
            return {...result,items:result.items.filter(job => { return targets.has(job.request.targetId); })};
        }
    };
}

function requireActive(state) {
    if (!state.active) { throw commandError('HISTORICAL_UNAVAILABLE','Canonical historical service is stopped'); }
}

function runtime(worker,routes,state) {
    const lifecycle = compositeLifecycle({outputs:[],inputs:[{
        start() { worker.start(); state.active = true; },
        stop() { state.active = false; return worker.stop(); }
    }]});
    return {...lifecycle,
        extraRoutes() { return [...routes]; },
        async drain() { requireActive(state); return await worker.drain(); }
    };
}

function requireAssigned(targetRuntime,targets,targetId) {
    if (!targets.has(targetId) || !['read-only','writable'].includes(targetRuntime.visibility(targetId)?.state)) {
        throw commandError('HISTORICAL_TARGET_NOT_ASSIGNED','Late observation is outside this edge assignment');
    }
}

async function routeLate(value,options,{state,targetRuntime,targets,jobs,coverage,worker}) {
    requireActive(state);
    const request = parseHistoricalRequest(value);
    const {targetId,commandId} = request;
    requireAssigned(targetRuntime,targets,targetId);
    options.signal?.throwIfAborted();
    const prior = await jobs.read(targetId,commandId);
    const edgeCoverage = prior ? undefined : await coverage(request,options);
    options.signal?.throwIfAborted();
    requireActive(state);
    requireAssigned(targetRuntime,targets,targetId);
    if (prior) { return jobs.register(request,prior.route); }
    return worker.route(request,edgeCoverage);
}

function edgeRuntime(options,jobs,targets,state) {
    const {coverage,targetRuntime,targetIds,token,central} = options;
    if (typeof coverage !== 'function' || typeof targetRuntime?.visibility !== 'function' || typeof targetRuntime?.commit !== 'function') {
        throw new TypeError('Edge historical service requires input coverage and an assigned authority');
    }
    const remote = historicalHttpClient(central);
    const worker = edgeHistoricalWorker({...options.worker,jobs,send(request,context) {
        requireActive(state);
        return remote.send(request,context);
    }});
    const routes = historicalProposalRoutes({token,targetIds,submitProposal(command) {
        requireActive(state);
        if (command.markup.length) { throw commandError('MARKUP_LEADER_REQUIRED','Historical proposals cannot authorize operator markup'); }
        return targetRuntime.commit(command);
    }});
    const admission = {state,targetRuntime,targets,jobs,coverage,worker};
    return {...runtime(worker,routes,state),
        route(value,context = {}) { return routeLate(value,context,admission); }
    };
}

function centralRuntime(options,jobs,state) {
    const {edgeForTarget,readContext,calculate,token,targetIds} = options;
    if (![edgeForTarget,readContext,calculate].every(port => { return typeof port === 'function'; })) {
        throw new TypeError('Central historical service requires archived context, calculation and an assigned edge route');
    }
    const worker = centralHistoricalWorker({...options.worker,jobs,readContext,calculate,async submitProposal(command,context) {
        requireActive(state);
        const remote = historicalHttpClient(await edgeForTarget(command.targetId,context));
        requireActive(state);
        return await remote.submitProposal(command,context);
    }});
    const routes = historicalAdmissionRoutes({token,targetIds,work:{admit(request) {
        requireActive(state);
        return worker.admit(request);
    }}});
    return runtime(worker,routes,state);
}

/**
 * Compose the site's historical service with start/stop and extraRoutes. Edge
 * coverage is supplied by the plant because the rule's mandatory inputs and
 * their retained, confirmed ranges differ by target and rule version.
 */
export default function segmentHistoricalRuntime(options) {
    const {role,targetIds} = options;
    if (!['edge','central'].includes(role) || !Array.isArray(targetIds) || !targetIds.length) {
        throw new TypeError('Canonical historical service requires an edge or central role and explicit targets');
    }
    const targets = new Set(targetIds);
    const jobs = jobScope(options,targets);
    const state = {active:false};
    if (role === 'edge') { return edgeRuntime(options,jobs,targets,state); }
    return centralRuntime(options,jobs,state);
}
