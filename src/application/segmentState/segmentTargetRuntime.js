import segmentCommandStomp from '../../infrastructure/messaging/stomp/segmentCommandStomp.js';
import segmentJournalAmqp from '../../infrastructure/messaging/rabbitmq/segmentJournalAmqp.js';
import segmentArchiveAmqp from '../../infrastructure/messaging/rabbitmq/segmentArchiveAmqp.js';
import resolveSecrets from '../runtime/resolveSecrets.js';
import openIsolatedSegmentState from './openIsolatedSegmentState.js';
import segmentEdgeLifecycle from './segmentEdgeLifecycle.js';
import { commandError } from './segmentCommand.js';

const edgeRole = 'segment-target';
const archiveRole = 'segment-archive';

function text(value) { return typeof value === 'string' && value.length > 0; }
function positive(value) { return Number.isSafeInteger(value) && value > 0; }
function brokerUrl(value) { return text(value) || text(value?.$secret); }

function readySpec(spec,role,ports) {
    if (!text(spec.targetId) || spec.targetId.length > 240) { throw new TypeError('A canonical target ID is required'); }
    if (role === archiveRole) {
        if (typeof ports.archive?.receive !== 'function' || !brokerUrl(spec.archive?.url) || !text(spec.archive?.queue)) {
            throw new TypeError('A canonical archive and its predeclared queue are required');
        }
    } else if (!brokerUrl(spec.command?.url) || !/^\/amq\/queue\/[^\s]+$/u.test(spec.command?.destination ?? '') ||
        !brokerUrl(spec.journal?.url) || !text(spec.journal?.exchange) || !text(spec.journal?.routingKey) ||
        ['exchanges','queues','bindings'].some(name => { return Object.hasOwn(spec.journal.options ?? {},name); }) ||
        typeof ports.recover !== 'function' || (spec.legacy && typeof ports.legacyIngress !== 'function')) {
        throw new TypeError('A canonical edge target requires prepared command and journal routes and a checkpoint recovery port');
    }
}

function archiveLifecycle(spec,context,ports) {
    const {targetId,archive} = spec;
    const projection = {async receive(event) {
        const receipt = await ports.archive.receive(event);
        const read = !receipt.blocked && receipt.position >= event.position;
        context.report({state:read ? 'running' : 'degraded',read,reason:receipt.blocked?.code});
        return receipt;
    }};
    const receiver = ports.transports.archive({...archive,targetIds:[targetId],archive:projection,
        quarantine(record) { return ports.quarantine({targetId,role:'archive',record},context); }});
    return {
        async start() {
            await receiver.start();
            context.report({state:'running'});
        },
        stop() { return receiver.stop(); }
    };
}

async function startAssigned(spec,context,ports,role) {
    if (await ports.confirmRoute(spec,context) !== true) {
        throw commandError('SEGMENT_ROUTE_UNVERIFIED','The control plane has not confirmed the assigned segment route');
    }
    context.signal.throwIfAborted();
    const settings = resolveSecrets(spec,context.secrets);
    if (role === archiveRole) { return archiveLifecycle(settings,context,ports); }
    const state = await ports.openState(context);
    context.signal.throwIfAborted();
    return segmentEdgeLifecycle(settings,context,ports,state);
}

function adapter(role,ports,entries) {
    return {
        validate(spec) { readySpec(spec,role,ports); },
        resources({targetId}) { return [`${role}:${targetId}`]; },
        create(spec,context) {
            const {targetId} = spec;
            const state = { lifecycle:null, stopped:false };
            return {
                async start() {
                    const lifecycle = await startAssigned(spec,context,ports,role);
                    context.signal.throwIfAborted();
                    if (state.stopped) { return; }
                    state.lifecycle = lifecycle;
                    entries.set(targetId,{lifecycle,context});
                    await lifecycle.start();
                },
                stop() {
                    state.stopped = true;
                    if (entries.get(targetId)?.lifecycle === state.lifecycle) { entries.delete(targetId); }
                    return state.lifecycle?.stop();
                }
            };
        }
    };
}

function runtimePorts({state,openState,confirmRoute,quarantine,transports,recover,legacyIngress,
    refreshMs = 2500,relayMs = 1000,drainLimit = 32,recoveryTimeoutMs = 10000}) {
    if (typeof confirmRoute !== 'function' || typeof quarantine !== 'function' ||
        ![refreshMs,relayMs,drainLimit,recoveryTimeoutMs].every(positive) || drainLimit > 128 ||
        (state && refreshMs >= (state.ttl ?? 15) * 1000)) {
        throw new TypeError('Canonical segment runtime requires route confirmation, durable rejection and bounded intervals');
    }
    return {confirmRoute,quarantine,recover,legacyIngress,refreshMs,relayMs,drainLimit,recoveryTimeoutMs,
        openState:openState ?? (() => { return openIsolatedSegmentState(state); }),
        transports:{command:segmentCommandStomp,journal:segmentJournalAmqp,archive:segmentArchiveAmqp,...transports}};
}

function validMarkup(token) { return text(token?.session) && text(token.lease) && /^[1-9]\d*$/u.test(token.lease); }

/** Build opt-in adapters for the existing Core assignment agent and local task runtime. */
export default function segmentTargetRuntime(options) {
    const ports = {...runtimePorts(options),archive:options.archive};
    const edges = new Map();
    const replicas = new Map();
    function writerFor(targetId) { return edges.get(targetId)?.lifecycle.writer() ?? null; }
    return {
        adapters:new Map([[edgeRole,adapter(edgeRole,ports,edges)],[archiveRole,adapter(archiveRole,ports,replicas)]]),
        writerFor,
        visibility(targetId) {
            const entry = edges.get(targetId) ?? replicas.get(targetId);
            if (!entry || entry.context.signal.aborted) { return {state:'unassigned'}; }
            return {state:writerFor(targetId) ? 'writable' : 'read-only',generation:entry.context.generation};
        },
        async commit(command,{markup,processing} = {}) {
            const {targetId} = command;
            const writer = writerFor(targetId);
            if (!writer) { throw commandError('WRITER_REQUIRED','No active writer for the assigned target'); }
            if (command.markup?.length && !validMarkup(markup)) {
                throw commandError('MARKUP_LEADER_REQUIRED','A current edge markup token is required');
            }
            return await edges.get(targetId).lifecycle.authority.commit(command,{writer,markup,processing});
        }
    };
}
