import { validateConnections } from './config.js';

/** Selects sampling policy by stream path while the fan-in remains the source inventory. */
function timing({ name, sampling }, config) {
    const match = sampling ?? (config.sampling || []).find((item) => {
        const parts = item.name.split('/');
        const path = name.split('/');
        return parts.length === path.length && parts.every((part, index) => {
            return part === '*' || part === path[index];
        });
    });
    const healthRequired = match?.healthRequired === undefined ? true : match.healthRequired;
    if (typeof healthRequired !== 'boolean') { throw new TypeError('OPC UA healthRequired must be boolean'); }
    return { publishMs: match?.publishMs ?? config.publishMs, heartbeatMs: match?.heartbeatMs ?? config.heartbeatMs, healthRequired };
}

/** Groups DSL point mappings by physical endpoint; machine identity belongs to each channel. */
export default function projectOpcuaSources(rows, config, deviceFor) {
    const connections = new Map();
    rows.forEach((row) => {
        const intervals = timing(row, config);
        const connection = connections.get(row.from) || { url: row.from, ...intervals, channels: [] };
        if (connection.publishMs !== intervals.publishMs || connection.heartbeatMs !== intervals.heartbeatMs || connection.healthRequired !== intervals.healthRequired) {
            throw new Error(`incompatible OPC UA sampling policies at ${row.from}`);
        }
        if (!row.mapping || !Object.keys(row.mapping).length) {
            throw new Error(`OPC UA stream ${row.name} requires a point mapping`);
        }
        const device = deviceFor(row);
        connection.channels.push(...Object.entries(row.mapping).map(([key, nodeId]) => {
            return { nodeId, key, device };
        }));
        connections.set(row.from, connection);
    });
    return validateConnections([...connections.values()]);
}
