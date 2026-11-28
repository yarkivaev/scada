/**
 * Maps a deployment namespace projection to the analytics namespace tree.
 *
 * Plant data uses `silence` and `binding.topic`. The library wants
 * `silenceSeconds` and `source`.
 *
 * @param {ReadonlyArray<object>} nodes - namespace() result
 * @returns {Array<object>} nodes for namespaceTree
 *
 * @example
 *   analyticsNamespaceNodes(namespace())[0].silenceSeconds;
 */
export default function analyticsNamespaceNodes(nodes) {
    return nodes.map((node) => {
        const mapped = {
            kind: node.kind,
            path: node.path,
            silenceSeconds: node.silence,
            title: node.title
        };
        if (node.binding && typeof node.binding.topic === 'string') {
            mapped.source = node.binding.topic;
        }
        if (node.binding && typeof node.binding.unit === 'string') {
            mapped.unit = node.binding.unit;
        }
        return mapped;
    });
}
