function validateQueuePlacement({ groups, mesh }) {
    if (mesh?.groupQueuePlacement !== 'eligible') { return; }
    for (const { id, home, preference } of groups) {
        if (!preference?.length || !preference.includes(home ?? preference[0])) {
            throw new TypeError(`Classify group ${id} home must be eligible`);
        }
    }
}

/** Expand reusable group workloads and shared watermark URLs into the mounted rules. */
export function compileClassifierRules({ workloads, watermarks, ...rules }) {
    validateQueuePlacement(rules);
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
