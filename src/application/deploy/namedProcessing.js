function machineType(template, types) {
    return Object.entries(types).find(([, type]) => { return type.signalTemplates?.includes(template); })?.[0];
}

function machinesAt(nodes, types, parent = '') {
    return (nodes ?? []).flatMap(({ id, template, nodes: children }) => {
        const path = parent ? `${parent}/${id}` : id;
        const type = template && machineType(template, types);
        return [...(type ? [{ id, path, type }] : []), ...machinesAt(children, types, path)];
    });
}

/** Load profiles by the machine type that uses them, sharing profile files when possible. */
export function readProcessingProfiles(document, load, parse) {
    const files = new Map();
    const profiles = Object.entries(document.machineTypes ?? {}).flatMap(([type, { processingProfile }]) => {
        if (processingProfile === undefined) { return []; }
        if (typeof processingProfile !== 'string' || !processingProfile.trim()) {
            throw new TypeError(`Invalid processing profile for ${type}`);
        }
        if (!files.has(processingProfile)) { files.set(processingProfile, parse(load(processingProfile), load)); }
        return [[type, files.get(processingProfile)]];
    });
    return profiles.length ? { ...document, processingProfiles: Object.fromEntries(profiles) } : document;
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

function assignmentEntries(all, workload, serverIds) {
    const nodes = workload.placement?.nodes;
    if (!Array.isArray(nodes) || !nodes.length || new Set(nodes).size !== nodes.length || nodes.some((node) => { return !serverIds.has(node); })) {
        throw new TypeError('Invalid workload placement');
    }
    return Object.entries(workload.assignments ?? {}).map(([id, assignment]) => {
        const { preferred, standby } = assignment.placement ?? {};
        const eligible = [preferred, standby].filter((node) => { return node !== undefined; });
        if (!eligible.length || new Set(eligible).size !== eligible.length || eligible.some((node) => { return !nodes.includes(node); })) {
            throw new TypeError(`Invalid workload placement for ${id}`);
        }
        return { id, nodes: eligible, machines: chooseMachines(all, id, assignment.machines) };
    });
}

/** Bind logical processing work to machine types without tying runtime ownership to its prerequisites. */
export function resolveWorkloads(document) {
    const all = machinesAt(document.namespace, document.machineTypes ?? {});
    const serverIds = new Set((document.servers ?? []).map(({ id }) => { return id; }));
    return Object.fromEntries(Object.entries(document.controlPlane?.workloads ?? {}).map(([id, workload]) => {
        const { run } = workload;
        if (typeof run !== 'string' || !run) { throw new TypeError(`Workload ${id} requires a runtime`); }
        const assignments = assignmentEntries(all, workload, serverIds);
        return [id, { run, nodes: workload.placement.nodes, assignments }];
    }));
}

function addOutputs(outputs, declarations, producer) {
    for (const [id, declaration] of Object.entries(declarations ?? {})) {
        const prior = outputs.get(id);
        if (typeof declaration?.type !== 'string' || !declaration.type || (prior && declaration.type !== prior.type)) {
            throw new TypeError(`Invalid or conflicting processing output ${id}`);
        }
        if (!prior) { outputs.set(id, { type: declaration.type, producers: [] }); }
        outputs.get(id).producers.push(producer);
    }
}

/** Map output streams to their processing workloads and eligible publishers. */
export function processingOutputs(document, workloads = resolveWorkloads(document)) {
    const outputs = new Map();
    for (const [workload, { assignments }] of Object.entries(workloads)) {
        for (const { machines, nodes } of assignments) {
            for (const { path: machine, type } of machines) {
                addOutputs(outputs, document.processingProfiles?.[type]?.outputs, { workload, machine, nodes });
            }
        }
    }
    return Object.fromEntries(outputs);
}
