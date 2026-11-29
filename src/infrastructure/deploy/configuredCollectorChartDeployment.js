import { execFileSync } from 'node:child_process';
import publicBrokerPlan from './publicBrokerPlan.js';
import executeConfiguredChartDeployment from './executeConfiguredChartDeployment.js';
import { brokerPolicy } from './securityPolicy.js';

/** Apply the common broker preparation, preflight and reconciliation around a collector chart. */
export default function configuredCollectorChartDeployment(policy, { chartRoot, resolveSecurity, plan, preflight, reconcile }) {
    return function deploy(action, execute = execFileSync, cluster = policy.defaultTarget, inputSecurity = null, document = null) {
        let broker;
        return executeConfiguredChartDeployment(policy, action, {
            chartRoot, execute,
            create() {
                const security = resolveSecurity(action, cluster, execute, inputSecurity);
                broker = brokerPolicy(security);
                const compiled = plan(cluster, document, security);
                return { plan: action === 'render' ? publicBrokerPlan(compiled) : compiled, bindings: { security, broker } };
            },
            preflight(current, kube) { preflight(current, execute, kube); },
            afterReady(current, kube) { reconcile(current, kube, broker, execute); }
        });
    };
}
