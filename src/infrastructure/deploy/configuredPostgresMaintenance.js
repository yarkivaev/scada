import expand from '../../application/deploy/expand.js';
import operatePostgresMaintenance from './operatePostgresMaintenance.js';
import postgresMaintenancePlan from './postgresMaintenancePlan.js';

/** Bind an existing chart's PostgreSQL workload and storage to the maintenance operations. */
export default function configuredPostgresMaintenance({ allowed, namespace, addressApi, fallbackClaim, pod, restore }, load, sourceFor) {
    function plan(target, backupId, { attempt = 1, document } = {}) {
        if (!allowed.includes(target)) { throw new TypeError('Exact database edge target required'); }
        const input = document ?? load();
        const { enabled, postgres } = sourceFor(target, input);
        const server = expand(input).servers.find(({ id }) => { return id === target; });
        const nodeAddress = new URL(server.api.find(({ id }) => { return id === addressApi; }).url).hostname;
        return postgresMaintenancePlan({ ...restore, context: target, namespace, enabled, nodeAddress,
            claim: postgres.existingClaim ?? fallbackClaim, pod }, backupId, attempt);
    }
    function operate(target, action, { execute, backupId, attempt = 1, document } = {}) {
        if (!['plan', 'backup', 'verify-restore', 'status'].includes(action)) { throw new TypeError('Unknown edge data action'); }
        const desired = plan(target, backupId ?? (action === 'status' ? '19700101-status' : undefined), { attempt, document });
        const result = operatePostgresMaintenance(desired, action, execute);
        return action === 'status' ? { ...result, backupId } : result;
    }
    return { plan, operate };
}
