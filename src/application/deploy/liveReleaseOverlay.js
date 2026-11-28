/** Apply live chart values while retaining generated fields inside selected components. */
export function liveChartValues(values, { replace, components } = {}) {
    const result = { ...values, ...replace };
    for (const [key, overlay] of Object.entries(components ?? {})) {
        result[key] = { ...values[key], ...overlay };
    }
    return result;
}

/** Overlay immutable release names and chart values by chart kind. */
export function liveChartApps(apps, declarations = {}) {
    return (apps ?? []).map((app) => {
        if (!Object.hasOwn(declarations, app.chart)) { return app; }
        const { values, ...identity } = declarations[app.chart];
        return { ...app, ...identity, values: { ...app.values, ...values } };
    });
}
