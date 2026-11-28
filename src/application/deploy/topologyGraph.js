/**
 * Project the configured topology onto the SCADA graph contract.
 *
 * @param {object} layout - layout
 * @param {string} [version] - optional package or env version
 * @returns {object} { plant, nodes, links }
 *
 * @example
 *   topologyGraph(layout);
 */
function shopNodes(layout) {
    return layout.shops.map((area) => {
        return { id: area.id, kind: 'shop', title: area.label, status: 'unknown' };
    });
}

function machineNode(entry) {
    const node = {
        id: entry.id,
        kind: 'machine',
        title: entry.label,
        parent: entry.shop,
        status: 'unknown'
    };
    if (entry.inspect) {
        node.inspect = entry.inspect;
    }
    return node;
}

function sensorNodes(entry) {
    if (!entry.sensors) {
        return { nodes: [], links: [] };
    }
    const nodes = [];
    const links = [];
    Object.keys(entry.sensors).forEach((key) => {
        const id = `${entry.id}-${key}`;
        nodes.push({ id, kind: 'collector', title: key, parent: entry.id, status: 'unknown' });
        links.push({ from: entry.id, to: id, kind: 'contains' });
    });
    return { nodes, links };
}

function collectorNodes(layout) {
    const nodes = [];
    const links = [];
    (layout.collectors || []).forEach((item) => {
        nodes.push({
            id: item.id,
            kind: 'collector',
            title: item.title,
            parent: item.shop,
            status: 'unknown'
        });
        item.feeds.forEach((machineId) => {
            links.push({ from: item.id, to: machineId, kind: 'feeds' });
        });
    });
    return { nodes, links };
}

export default function topologyGraph(layout, version) {
    const plant = { id: layout.plant, title: layout.title };
    if (version) {
        plant.version = version;
    }
    const nodes = [...shopNodes(layout)];
    const links = [];
    layout.machines.forEach((entry) => {
        nodes.push(machineNode(entry));
        links.push({ from: entry.shop, to: entry.id, kind: 'contains' });
        const nested = sensorNodes(entry);
        nodes.push(...nested.nodes);
        links.push(...nested.links);
    });
    const extra = collectorNodes(layout);
    nodes.push(...extra.nodes);
    links.push(...extra.links);
    return { plant, nodes, links };
}
