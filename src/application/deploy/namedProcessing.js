import deploymentTemplate from '../../infrastructure/deploy/deploymentTemplate.js';
import { treePaths } from './expandNamespace.js';

function machineType(template, types) {
    return Object.entries(types).find(([, type]) => { return type.signalTemplates?.includes(template); })?.[0];
}

function machinesAt(nodes, types, parent = '') {
    return (nodes ?? []).flatMap(({ id, template, type: declared, nodes: children }) => {
        const path = parent ? `${parent}/${id}` : id;
        const type = declared ?? (template && machineType(template, types));
        return [...(type ? [{ id, path, type }] : []), ...machinesAt(children, types, path)];
    });
}

function profileEntries(declarations, read) {
    return Object.entries(declarations ?? {}).flatMap(([id, { processingProfile }]) => {
        if (processingProfile === undefined) { return []; }
        if (typeof processingProfile !== 'string' || !processingProfile.trim()) {
            throw new TypeError(`Invalid processing profile for ${id}`);
        }
        return [[id, read(processingProfile)]];
    });
}

/** Load workload and legacy machine-type profiles, sharing files between their users. */
export function readProcessingProfiles(document, load, parse) {
    const files = new Map();
    function read(path) {
        if (!files.has(path)) { files.set(path, parse(load(path), load)); }
        return files.get(path);
    }
    const profiles = profileEntries(document.machineTypes, read);
    const workloads = profileEntries(document.controlPlane?.workloads, read);
    if (!profiles.length && !workloads.length) { return document; }
    return { ...document, ...(profiles.length && { processingProfiles: Object.fromEntries(profiles) }),
        ...(workloads.length && { workloadProcessingProfiles: Object.fromEntries(workloads) }) };
}

function chooseMachines(all, id, selector) {
    const matches = selector?.type
        ? all.filter(({ type }) => { return type === selector.type; })
        : all.filter(({ id: short, path }) => { return id === short || id === path; });
    if (!matches.length || (!selector?.type && matches.length !== 1)) {
        throw new TypeError(`Invalid workload machine assignment ${id}`);
    }
    return matches;
}

function validNodes(nodes, serverIds, message) {
    if (!Array.isArray(nodes) || !nodes.length || new Set(nodes).size !== nodes.length || nodes.some((node) => { return !serverIds.has(node); })) {
        throw new TypeError(message);
    }
    return nodes;
}

function assignmentEntries(all, workload, serverIds) {
    const nodes = validNodes(workload.placement?.nodes, serverIds, 'Invalid workload placement');
    return Object.entries(workload.assignments ?? {}).map(([id, assignment]) => {
        const { preferred, standby } = assignment.placement ?? {};
        const eligible = [preferred, standby].filter((node) => { return node !== undefined; });
        if (!eligible.length || new Set(eligible).size !== eligible.length || eligible.some((node) => { return !nodes.includes(node); })) {
            throw new TypeError(`Invalid workload placement for ${id}`);
        }
        return { id, nodes: eligible, machines: chooseMachines(all, id, assignment.machines) };
    });
}

function processingScope(all, paths, id, bindings) {
    const scope = bindings.objectPath;
    if (scope === undefined) {
        return { machines: all.filter(({ type }) => { return type === id; }) };
    }
    if (typeof scope !== 'string' || !paths.has(scope)) {
        throw new TypeError(`Invalid processing object path for ${id}`);
    }
    const machines = all.filter(({ path }) => { return path === scope; });
    return machines.length ? { machines } : { machines, scope };
}

function bindProcessing(id, workload, profile, { all, paths, serverIds }) {
    const nodes = validNodes(workload.placement?.eligible, serverIds, `Invalid workload placement for ${id}`);
    const { run = 'processing', with: bindings = {} } = workload;
    if (!bindings || typeof bindings !== 'object' || Array.isArray(bindings)) {
        throw new TypeError(`Invalid processing parameters for ${id}`);
    }
    if (!profile || typeof profile !== 'object' || Array.isArray(profile)) {
        throw new TypeError(`Missing processing profile for ${id}`);
    }
    if (typeof run !== 'string' || !run) { throw new TypeError(`Workload ${id} requires a runtime`); }
    const processing = deploymentTemplate(profile, bindings);
    return { run, nodes, assignments: [{ id, nodes, ...processingScope(all, paths, id, bindings), processing }] };
}

/** Bind logical processing work to machine types without tying runtime ownership to its prerequisites. */
export function resolveWorkloads(document) {
    const all = machinesAt(document.namespace, document.machineTypes ?? {});
    const serverIds = new Set((document.servers ?? []).map(({ id }) => { return id; }));
    const paths = new Set(treePaths(document.namespace));
    return Object.fromEntries(Object.entries(document.controlPlane?.workloads ?? {}).map(([id, workload]) => {
        if (workload.processingProfile !== undefined) {
            return [id, bindProcessing(id, workload, document.workloadProcessingProfiles?.[id], { all, paths, serverIds })];
        }
        const { run } = workload;
        if (typeof run !== 'string' || !run) { throw new TypeError(`Workload ${id} requires a runtime`); }
        const assignments = assignmentEntries(all, workload, serverIds);
        return [id, { run, nodes: workload.placement.nodes, assignments }];
    }));
}

function addOutputs(outputs, declarations, producer, prefix = '') {
    for (const [name, declaration] of Object.entries(declarations ?? {})) {
        const id = `${prefix}${name}`;
        const prior = outputs.get(id);
        const type = declaration?.type;
        const path = prefix ? declaration?.path : undefined;
        const validPath = path === undefined || (typeof path === 'string' && path.split('/').every(Boolean));
        if (typeof type !== 'string' || !type || !validPath || (prior && (type !== prior.type || path !== prior.path))) {
            throw new TypeError(`Invalid or conflicting processing output ${id}`);
        }
        if (!prior) { outputs.set(id, { type, ...(path !== undefined && { path }), producers: [] }); }
        outputs.get(id).producers.push(producer);
    }
}

function addAssignmentOutputs(outputs, document, workload, { machines, nodes, scope, processing }) {
    if (processing && !machines.length) {
        addOutputs(outputs, processing.outputs, { workload, ...(scope && { machine: scope }), nodes }, `${workload}.`);
    }
    for (const { path: machine, type } of machines) {
        const declarations = processing ? processing.outputs : document.processingProfiles?.[type]?.outputs;
        addOutputs(outputs, declarations, { workload, machine, nodes }, processing ? `${workload}.` : '');
    }
}

/** Map output streams to their processing workloads and eligible publishers. */
export function processingOutputs(document, workloads = resolveWorkloads(document)) {
    const outputs = new Map();
    for (const [workload, { assignments }] of Object.entries(workloads)) {
        for (const assignment of assignments) {
            addAssignmentOutputs(outputs, document, workload, assignment);
        }
    }
    return Object.fromEntries(outputs);
}
