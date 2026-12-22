import requestFromWorkload from '../deploy/requestFromWorkload.js';

/** Route controller operations to the running workload with catalog and target validation. */
export default function controllerOperation(action, plan, kube, device, policy) {
    const operation = Object.hasOwn(policy.actions, action) && policy.actions[action];
    if (!operation) { throw new Error('Unknown HMI operation'); }
    const { catalog } = plan.values;
    if (operation.device && !catalog.devices.some(({ id }) => { return id === device; })) {
        throw new Error('HMI action requires a declared tablet');
    }
    return requestFromWorkload(kube, {
        workload: policy.workload, url: `${policy.baseUrl}/${operation.path}`, method: operation.method,
        tokenEnv: policy.tokenEnv, configuration: { ...policy.configuration, expected: catalog },
        body: operation.device ? { device, action } : undefined,
        requireApplied: operation.requireApplied === true
    });
}
