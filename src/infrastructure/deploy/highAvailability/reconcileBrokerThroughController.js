import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const script = fileURLToPath(new URL('./controllerReconcile.js', import.meta.url));

/** Reconcile from the deployment controller, sending credentials through standard input. */
export function reconcileBrokerThroughController(plan, options, { mesh, brokerPruning }, execute = execFileSync) {
    const input = {
        desired: plan.values.rabbitmq.definitions, options: { ...options, delegatedBindings: plan.brokerDelegatedBindings }, pruneShovels: plan.brokerPruneShovels ?? [],
        context: plan.context, namespace: plan.namespace, prefix: plan.values.prefix,
        rules: { mesh: { upstreamPrefix: mesh.upstreamPrefix, policy: mesh.policy, delegatedUpstreams: mesh.delegatedUpstreams }, brokerPruning }
    };
    try {
        return execute(process.execPath, [script], {
            input: JSON.stringify(input), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'], timeout: 120000
        });
    } catch { throw new Error('Controller broker reconciliation failed'); }
}
