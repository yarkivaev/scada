import { permit } from '../../deploy/highAvailability/classifyGate.js';

/** Select the request owner given the application's mapping from request URL to group. */
export default function classifyRouting(groupFor) {
    return (nodeId, record, urls, path) => {
        const group = groupFor(path);
        if (!group) { return { kind: 'local' }; }
        const row = record?.[group];
        if (permit(nodeId, row) === 'run') { return { kind: 'local' }; }
        if (row?.pending === nodeId) { return { kind: 'wait' }; }
        if (row?.active && row.active !== nodeId && urls[row.active]) { return { kind: 'proxy', node: row.active }; }
        return { kind: 'wait' };
    };
}
