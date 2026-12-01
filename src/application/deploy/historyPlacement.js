function validateCache(cache, node) {
    if (!cache || typeof cache !== 'object' || Array.isArray(cache)) {
        throw new TypeError(`History cache must map groups to streams on ${node}`);
    }
    for (const [group, streams] of Object.entries(cache)) {
        if (!Array.isArray(streams) || !streams.length || new Set(streams).size !== streams.length
            || streams.some((id) => { return typeof id !== 'string' || !id; })) {
            throw new TypeError(`Invalid cache streams for ${group} on ${node}`);
        }
    }
}

function storageRules(document) {
    const servers = new Set(document.servers.map(({ id }) => { return id; }));
    return Object.entries(document.history).map(([node, { state, cache = {}, restore, retentionDays }]) => {
        if (!servers.has(node)) { throw new TypeError(`Unknown history node ${node}`); }
        if (retentionDays !== undefined && (!Number.isSafeInteger(retentionDays) || retentionDays < 1)) {
            throw new TypeError(`History retentionDays must be a positive integer for ${node}`);
        }
        validateCache(cache, node);
        return { node, state: state === undefined ? [] : [state].flat(), cache, restore };
    });
}

function historyReplicas(rules, placements) {
    const entries = rules.flatMap(({ node, cache, restore }) => {
        return Object.keys(cache)
            .map((group) => { return [group, { ...restore?.[group], standby: node }]; });
    });
    const cached = new Map(entries);
    if (cached.size !== entries.length) { throw new TypeError('A history group can have only one standby'); }
    const groups = new Set([...Object.values(placements).flat(), ...cached.keys()]);
    return Object.fromEntries([...groups].filter((group) => { return cached.has(group); })
        .map((group) => { return [group, cached.get(group)]; }));
}

/** Adapt the node storage rules to state owners and standby replicas. */
export function resolveHistoryPlacement(document) {
    if (!document?.history) { return document; }
    const rules = storageRules(document);
    const placements = Object.fromEntries(rules.filter(({ state }) => { return state.length; })
        .map(({ node, state }) => { return [node, state]; }));
    const replicas = historyReplicas(rules, placements);
    const { controlPlane } = document;
    return { ...document, controlPlane: { ...controlPlane,
        ...(Object.keys(placements).length && { localState: { ...controlPlane?.localState, placements } }),
        ...(Object.keys(replicas).length && { history: { ...controlPlane?.history, replicas } }) } };
}

export function archiveNode(document, fallback) {
    if (!document.history && fallback) { return fallback; }
    const archives = document.history
        ? Object.keys(document.history).filter((id) => { return document.history[id].archive === 'delivered'; })
        : document.servers.filter(({ profile }) => { return profile?.id === 'archive'; }).map(({ id }) => { return id; });
    if (archives.length !== 1) { throw new TypeError('Control plane requires exactly one archive server'); }
    return archives[0];
}

export function retentionFor(document, node) {
    return document.history?.[node]?.retentionDays;
}
