import metricsRelation, { annotatedPoints, legacyChartRelation, rawMetricsRelation } from './metricsRelation.js';

async function query(client, sql, params) {
    const result = await client.query({ query: sql, query_params: params, format: 'JSONEachRow' });
    return result.json();
}
function densityChecks(sql) {
    const checks = new Map();
    let cleaned = sql;
    for (const [marker, encoded] of sql.matchAll(/\/\*scada-density-range:(?<encoded>[^*]+)\*\//gu)) {
        cleaned = cleaned.replaceAll(marker,'');
        if (!checks.has(encoded)) {
            const {since,until,gap} = JSON.parse(decodeURIComponent(encoded));
            checks.set(encoded,`SELECT DISTINCT topic FROM (${annotatedPoints(since,until)})
                WHERE (empty({scadaDensityTopics:Array(String)}) OR topic IN {scadaDensityTopics:Array(String)})
                AND (valid_certificate OR (compactable AND island_n>2)) AND first_ts<last_ts
                ${gap === undefined ? '' : `AND max_gap_ms>(${gap})`}
                AND toUnixTimestamp64Milli(first_ts)<=(${until}) AND toUnixTimestamp64Milli(last_ts)>=(${since})`);
        }
    }
    return {cleaned,checks:[...checks.values()]};
}
async function density(client, sql, params) {
    const {cleaned,checks} = densityChecks(sql);
    if (!checks.length) { return cleaned; }
    // One bounded request protects all ranges; serial checks could outlive cleanup grace.
    const unavailable = await query(client,`/*scada-density-check*/SELECT topic FROM (${checks.join(' UNION ALL ')}) LIMIT 1`,
            {...params,scadaDensityTopics:params.topics ?? (params.topic ? [params.topic] : [])});
    if (unavailable.length) {
        const error = new Error('Exact sample density is unavailable in sealed compacted history; use canonical values or persisted classifications');
        Object.assign(error,{code:'SCADA_HISTORY_DENSITY_UNAVAILABLE',status:409,statusCode:409});
        throw error;
    }
    return cleaned;
}
function legacySql(sql) {
    let legacy = sql.replace(/\/\*scada-native-chart-range\*\/[\s\S]*?\/\*end-scada-native-chart-range\*\//gu, legacyChartRelation)
        .replace(/\/\*scada-native-range\*\/[\s\S]*?\/\*end-scada-native-range\*\//gu, 'scada.metrics');
    for (const relation of [rawMetricsRelation, metricsRelation]) {
        legacy = legacy.replaceAll(relation, 'scada.metrics');
    }
    return densityChecks(legacy).cleaned;
}

const confirmedNative = new WeakSet();

function missingNative(error) {
    return String(error.code) === '60'
        && ['metrics_points_v4', 'metrics_state_v4'].some(name => { return String(error.message).includes(name); });
}

async function legacyOnly(client) {
    if (confirmedNative.has(client)) { return false; }
    const tables = await query(client, "SELECT name FROM system.tables WHERE database='scada' AND name IN ('metrics_points_v4','metrics_state_v4','metrics_points_v3','metrics_state_v3','metrics_rejected_v3','metrics_canonical','metrics_compact_v2')", {});
    const names = new Set(tables.map(row => { return row.name; }));
    if (names.has('metrics_points_v4') && names.has('metrics_state_v4')) {
        confirmedNative.add(client);
        return false;
    }
    if (names.size) {
        throw new Error('Incomplete native schema or previous canonical storage requires an explicit v4 migration');
    }
    return true;
}

/** Select legacy reads before sending native SQL to a legacy-only installation. */
export default async function metricsQuery(client, sql, params) {
    const expanded = sql.replace(/\bscada\.metrics_raw_read\b/giu,rawMetricsRelation)
        .replace(/\bscada\.metrics_read\b/giu,metricsRelation);
    const legacy = legacySql(expanded);
    const hasNativeRelation = legacy !== densityChecks(expanded).cleaned;
    if (hasNativeRelation && await legacyOnly(client)) {
        return query(client, legacy, params);
    }
    try {
        return await query(client, await density(client, expanded, params), params);
    } catch (error) {
        if (!hasNativeRelation || !missingNative(error)) { throw error; }
        // A migration can replace the schema while a connection is still alive.
        confirmedNative.delete(client);
        if (await legacyOnly(client)) { return query(client, legacy, params); }
        throw error;
    }
}
