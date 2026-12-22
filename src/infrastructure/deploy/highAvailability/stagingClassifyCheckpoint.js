import deploymentPatch from '../deploymentPatch.js';

const namespace = 'scada-icht2-rehearsal';
const groupId = 'icht2';
const nodes = ['edge-icht-2-rehearsal', 'edge-icht-2-standby-rehearsal'];
const mode = 'edge-etcd';
const legacyPrefix = 'SCADA_BROKER_CHECKPOINT_';
const processorPrefix = 'SCADA_STREAM_PROCESSOR_CHECKPOINT_';
const commandName = 'SCADA_STREAM_PROCESSOR_COMMAND_DESTINATION';
const legacyCommandName = 'SUPERVISOR_SEGMENT_COMMAND_DESTINATION';

function deploymentFor(local, node) {
    const groups = local[node];
    if (Object.keys(groups ?? {}).length !== 1 || groups[groupId]?.length !== 1 || !groups[groupId][0]?.name) {
        throw new TypeError('Checkpoint rehearsal needs one dedicated Supervisor deployment on each rehearsal node');
    }
    return groups[groupId][0].name;
}

/** Validate the opt-in only within the isolated IChT-2 staging installation. */
export function configure(rules, applyNamespace = rules.namespace) {
    const config = rules.checkpointRehearsal;
    if (config === undefined) { return null; }
    if (rules.namespace !== namespace || applyNamespace !== namespace) { throw new TypeError('Checkpoint rehearsal requires its isolated rehearsal namespace'); }
    if (typeof config?.image !== 'string' || !/^[^\s@]+@sha256:[0-9a-f]{64}$/u.test(config.image)
        || typeof config.targetId !== 'string' || !/^icht2\/rehearsal\/[\w-]+$/u.test(config.targetId)) {
        throw new TypeError('Checkpoint rehearsal requires the exact candidate image digest and isolated target ID');
    }
    const preference = rules.groups.find(row => { return row.id === groupId; })?.preference ?? [];
    const pinned = preference.length === 1 && preference[0] === nodes[0];
    const handoff = preference.length === nodes.length && nodes.every(node => { return preference.includes(node); });
    if (rules.groups.length !== 1 || (!pinned && !handoff) || Object.keys(rules.local).length !== preference.length) {
        throw new TypeError('Checkpoint rehearsal requires the primary IChT-2 rehearsal node or both dedicated rehearsal nodes');
    }
    const deployments = Object.fromEntries(preference.map(node => { return [node, deploymentFor(rules.local, node)]; }));
    return { namespace, groupId, deployments, targetId: config.targetId, image: config.image };
}

export function stageChoice(plan, previous, { active, pending = null }) {
    if (Object.keys(previous).length && (previous.checkpointStore !== mode || !Number.isSafeInteger(previous.generation)
        || previous.generation < 1 || !Object.hasOwn(plan.deployments, previous.active))) {
        throw new Error('Checkpoint rehearsal requires an unused classify record or a valid edge checkpoint assignment');
    }
    if (!Object.hasOwn(plan.deployments, active) || pending !== null && !Object.hasOwn(plan.deployments, pending)) {
        throw new Error('Checkpoint rehearsal selected an undeclared Supervisor node');
    }
    const generation = (previous.generation ?? 0) + Number(active !== previous.active);
    if (!Number.isSafeInteger(generation)) { throw new Error('Checkpoint rehearsal generation is exhausted'); }
    return { active, pending, generation, checkpointStore: mode };
}

export function stageSteps(plan, node, record) {
    if (!Object.hasOwn(plan.deployments, node) || record?.checkpointStore !== mode
        || !Number.isSafeInteger(record.generation) || record.generation < 1) { return null; }
    return { ...plan, name: plan.deployments[node], replicas: record.active === node ? 1 : 0, generation: record.generation };
}

function checkpointEnvironment(env) {
    const canonical = env.has(`${processorPrefix}GENERATION`);
    const envPrefix = canonical ? processorPrefix : legacyPrefix;
    const otherPrefix = canonical ? legacyPrefix : processorPrefix;
    if ([...env.keys()].some(name => { return name.startsWith(otherPrefix); })) {
        throw new Error('Declare one checkpoint environment family so the controller can update its generation');
    }
    const command = env.get(commandName)?.value ?? env.get(legacyCommandName)?.value;
    if (env.has(commandName) && env.has(legacyCommandName) && env.get(legacyCommandName)?.value !== command) {
        throw new Error('Checkpoint rehearsal has conflicting output queues');
    }
    return { envPrefix, generationName: `${envPrefix}GENERATION`, command };
}

function checkedEnvironment(body, step) {
    const container = body.spec?.template?.spec?.containers?.[0];
    if (body.metadata?.namespace !== step.namespace || body.metadata?.name !== step.name || container?.image !== step.image) {
        throw new Error('Checkpoint rehearsal must use its dedicated deployment and exact candidate image digest');
    }
    const rows = container.env ?? [];
    const env = new Map(rows.map(row => { return [row.name, row]; }));
    if (['SUPERVISOR_LEASE_URL', 'SUPERVISOR_LEASE_URL_HELD', 'SUPERVISOR_LOCAL_HISTORY'].some(name => { return env.has(name); })) {
        throw new Error('Checkpoint rehearsal Supervisor must have no PostgreSQL lease or local history');
    }
    const { envPrefix, generationName, command } = checkpointEnvironment(env);
    const secret = env.get(`${envPrefix}TOKEN`)?.valueFrom?.secretKeyRef;
    if (env.size !== rows.length || !/^\/amq\/queue\/[^\s/]+$/u.test(command) || env.get(`${envPrefix}TARGET`)?.value !== step.targetId
        || !/^https?:\/\/[^\s]+$/u.test(env.get(`${envPrefix}URL`)?.value) || !secret?.name || !secret.key
        || !/^(?:0|[1-9]\d*)$/u.test(env.get(generationName)?.value) || !Number.isSafeInteger(Number(env.get(generationName).value))) {
        throw new Error('Checkpoint rehearsal Supervisor must declare the scoped gateway, secret reference and generation');
    }
    return { generation: Number(env.get(generationName).value), generationName };
}

/** Change only the dynamic generation and replica count on the predeclared staging deployment. */
export function stageOperation(body, step) {
    const { generation, generationName } = checkedEnvironment(body, step);
    if (generation > step.generation) { return null; }
    if (step.replicas === 0 || generation !== step.generation && body.spec.replicas !== 0) {
        return deploymentPatch(body, { replicas: 0 });
    }
    return deploymentPatch(body, { environment: { [generationName]: String(step.generation) }, replicas: step.replicas });
}

export function stagePrepared(body, step) {
    checkedEnvironment(body, step);
    return body.spec.replicas === 0 && (body.status?.replicas ?? 0) === 0
        && body.status?.observedGeneration === body.metadata.generation;
}
