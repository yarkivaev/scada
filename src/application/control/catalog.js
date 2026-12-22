const identifier = /^[\w.:-]{1,200}$/u;
function serialSpec(spec) { return spec.adapter === 'serial' || String(spec.from ?? '').startsWith('rtu:'); }
function validateTaskSpecs(task, nodes) {
    if (serialSpec(task.spec) && !task.pinnedNode) { throw new TypeError('Serial task requires pinnedNode'); }
    const { specByNode } = task;
    if (specByNode === undefined) { return; }
    if (!specByNode || typeof specByNode !== 'object' || Array.isArray(specByNode)) {
        throw new TypeError('Invalid placement-specific task specifications');
    }
    for (const [node, spec] of Object.entries(specByNode)) {
        if (!nodes.has(node) || (task.pinnedNode && node !== task.pinnedNode)
            || (task.eligibleNodes && !task.eligibleNodes.includes(node))
            || !spec || spec.adapter !== task.spec.adapter || (serialSpec(spec) && !task.pinnedNode)) {
            throw new TypeError('Invalid placement-specific task specification');
        }
    }
}
export default function validateCatalog(catalog) {
    if (!catalog || typeof catalog.version !== 'string' || (catalog.controlEpoch !== undefined && (typeof catalog.controlEpoch !== 'string' || !catalog.controlEpoch.length)) || !Array.isArray(catalog.nodes) || !Array.isArray(catalog.tasks)) {
        throw new TypeError('Invalid control catalog');
    }
    const nodes = new Set();
    for (const node of catalog.nodes) {
        if (typeof node.id !== 'string' || !identifier.test(node.id) || nodes.has(node.id) || !Number.isFinite(node.capacity) || node.capacity <= 0) { throw new TypeError('Invalid control node'); }
        nodes.add(node.id);
    }
    const tasks = new Set();
    for (const task of catalog.tasks) {
        if (typeof task.taskId !== 'string' || tasks.has(task.taskId) || !task.spec?.adapter || !Number.isSafeInteger(task.copies ?? 2) || (task.copies ?? 2) < 1
            || !Number.isFinite(task.cost ?? 1) || (task.cost ?? 1) <= 0 || (task.pinnedNode && !nodes.has(task.pinnedNode))
            || (task.eligibleNodes && (!Array.isArray(task.eligibleNodes) || task.eligibleNodes.some((id) => { return !nodes.has(id); })))
            || (task.preference && (!Array.isArray(task.preference) || new Set(task.preference).size !== task.preference.length || task.preference.some((id) => { return !nodes.has(id) || (task.eligibleNodes && !task.eligibleNodes.includes(id)); })))
            || (task.near && (!Array.isArray(task.near) || new Set(task.near).size !== task.near.length || task.near.some((id) => { return !identifier.test(id); })))) {
            throw new TypeError('Invalid control task');
        }
        validateTaskSpecs(task, nodes);
        tasks.add(task.taskId);
    }
    return catalog;
}
