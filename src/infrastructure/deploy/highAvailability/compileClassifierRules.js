function validateDelegatedUpstreams(mesh) {
    const scopes = mesh?.delegatedUpstreams;
    if (scopes === undefined) { return; }
    if (scopes === null || typeof scopes !== 'object' || Array.isArray(scopes)
        || Object.entries(scopes).some(([node, peers]) => {
            return !node || !Array.isArray(peers) || new Set(peers).size !== peers.length
                || peers.some((peer) => { return typeof peer !== 'string' || !peer || peer === node; });
        })) {
        throw new TypeError('Invalid delegated federation upstreams');
    }
}

function validateMesh({ groups, mesh }) {
    validateDelegatedUpstreams(mesh);
    const exchangeOnly = new Set(mesh?.exchangeOnlyNodes);
    const eligibleOnly = mesh?.groupQueuePlacement === 'eligible';
    for (const { id, home, preference, keys } of groups) {
        if (eligibleOnly && (!preference?.length || !preference.includes(home ?? preference[0]))) {
            throw new TypeError(`Classify group ${id} home must be eligible`);
        }
        const source = home ?? preference?.[0];
        if (preference?.some((node) => { return node !== source && (exchangeOnly.has(source) || exchangeOnly.has(node)); })) {
            throw new TypeError(`Classify group ${id} uses an exchange-only node for a shovel`);
        }
        if ((eligibleOnly || exchangeOnly.size > 0) && preference?.length > 1 && !keys?.length) {
            throw new TypeError(`Classify group ${id} needs routing keys for a shovel`);
        }
    }
}

/** Expand reusable group workloads and shared watermark URLs into the mounted rules. */
export function compileClassifierRules({ workloads, watermarks, ...rules }) {
    validateMesh(rules);
    const groups = new Set(rules.groups.map(({ id }) => { return id; }));
    const local = { ...rules.local };
    for (const { name, nodes, groups: owned } of workloads ?? []) {
        for (const group of owned) {
            if (!groups.has(group)) { throw new TypeError(`Unknown classify group ${group}`); }
            for (const node of nodes) {
                const current = local[node]?.[group] ?? [];
                local[node] = { ...local[node], [group]: [...current, { name }] };
            }
        }
    }
    const watermarkUrls = { ...rules.watermarkUrls };
    for (const { url, nodes } of watermarks ?? []) {
        for (const node of nodes) {
            watermarkUrls[node] = url;
        }
    }
    return { ...rules, local, watermarkUrls };
}
