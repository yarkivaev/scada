/** Expand reusable group workloads and shared watermark URLs into the mounted rules. */
export function compileClassifierRules({ workloads, watermarks, ...rules }) {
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
