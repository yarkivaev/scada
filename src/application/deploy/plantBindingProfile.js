function taxonomy(declarations) {
    return Object.freeze(Object.fromEntries(Object.entries(declarations).map(([section, value]) => {
        const declared = Array.isArray(value) ? Object.freeze([...value]) : value;
        return [section, () => { return declared; }];
    })));
}

/** Combine an installation's topology, taxonomy and application-supplied integrations. */
export default function plantBindingProfile({ topology, taxonomy: declarations, integrations }) {
    return function profile() {
        const layout = topology();
        const tags = taxonomy(declarations);
        const links = integrations();
        return Object.freeze({
            name() { return layout.plant; },
            topology() { return layout; },
            taxonomy() { return tags; },
            integrations() { return links; },
            machines() {
                return layout.machines.map(({ device, id: machine, shop, kind }) => { return Object.freeze({ device, machine, shop, kind }); });
            }
        });
    };
}
