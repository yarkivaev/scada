import { versionedControlCatalog } from './controlPlan.js';
import { resolveCollection } from './namedCollection.js';

/** Compile assignment specs from readers and pin consumers to their local state. */
export default function compileNamedControlCatalog(document, config, { readerTasks, observe, localTasks = () => { return []; } }) {
    const { readers } = resolveCollection(document);
    const physical = readers.flatMap((reader) => {
        const { eligible, copies, cost } = reader;
        return readerTasks(reader).map(({ taskId, spec, specVersion, pinnedNode, specByNode }) => {
            if (pinnedNode !== undefined && (copies !== 1 || eligible.length !== 1 || pinnedNode !== eligible[0])) {
                throw new TypeError(`Reader ${reader.id} pins a task outside its placement policy`);
            }
            observe?.(reader, taskId);
            return { taskId, spec, specVersion, copies, cost, eligibleNodes: eligible,
                ...(specByNode !== undefined && { specByNode }),
                ...(pinnedNode === undefined ? { preference: eligible } : { pinnedNode }) };
        });
    });
    const local = config.nodes.flatMap((node) => {
        return localTasks(node).map(({ taskId, spec, specVersion }) => {
            observe?.(reader, taskId);
            return { taskId, spec, specVersion, copies: 1, cost: 1, eligibleNodes: [node.id], pinnedNode: node.id };
        });
    });
    return versionedControlCatalog({ version: config.version, controlEpoch: config.controlEpoch, nodes: config.nodes, tasks: [...physical, ...local] });
}
