/**
 * Edge machine list from EDGE_MACHINES or the plant profile.
 *
 * @example
 *   const rows = edgeDescriptors(process.env, profile);
 *
 * @param {object} env - process environment
 * @param {{ machines: function(): Array }} profile - plant profile
 * @returns {Array<{device: string, id: string, shop?: string, kind?: string}>}
 */
export default function edgeDescriptors(env, profile) {
    const raw = env.EDGE_MACHINES;
    if (typeof raw === 'string' && raw.length > 0) {
        return JSON.parse(raw).map((entry) => {
            return {
                device: entry.device,
                id: entry.id,
                shop: entry.shop,
                kind: entry.kind
            };
        });
    }
    return profile.machines().map((entry) => {
        return {
            device: entry.device,
            id: entry.machine,
            shop: entry.shop,
            kind: entry.kind
        };
    });
}
