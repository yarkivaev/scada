function workloadsByType(type, declarations) {
    if (!declarations || typeof declarations !== 'object' || Array.isArray(declarations)) {
        throw new TypeError(`Workload type ${type} must contain a map of workloads`);
    }
    return Object.entries(declarations).map(([id, workload]) => {
        if (!workload || typeof workload !== 'object' || Array.isArray(workload) || Object.hasOwn(workload, 'run')) {
            throw new TypeError(`Invalid grouped workload ${type}.${id}`);
        }
        return [`${id}-${type}`, { run: type, ...workload }];
    });
}

export function normalizeWorkloadDeclarations(source) {
    const { workloads } = source?.controlPlane ?? {};
    if (workloads === undefined) { return source; }
    if (!workloads || typeof workloads !== 'object' || Array.isArray(workloads)) {
        throw new TypeError('Workloads must be a map');
    }
    if (Object.values(workloads).every((workload) => { return typeof workload?.run === 'string' || typeof workload?.processingProfile === 'string'; })) { return source; }
    const entries = Object.entries(workloads).flatMap(([id, workload]) => {
        return typeof workload?.run === 'string' || typeof workload?.processingProfile === 'string' ? [[id, workload]] : workloadsByType(id, workload);
    });
    const compiled = new Map(entries);
    if (compiled.size !== entries.length) { throw new TypeError('Duplicate compiled workload ID'); }
    return { ...source, controlPlane: { ...source.controlPlane, workloads: Object.fromEntries(compiled) } };
}
