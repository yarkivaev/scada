import { readFileSync } from 'node:fs';
import { kubectlPortForward } from '../../management/kubectlPortForward.js';
import { reconcileRabbitmqTopology } from '../../messaging/rabbitmq/reconcile.js';
import { brokerOwnership } from './brokerOwnership.js';

try {
    const { context, namespace, prefix, options, desired, pruneShovels, rules } = JSON.parse(readFileSync(0, 'utf8'));
    const changed = await kubectlPortForward({ context, namespace, target: `statefulset/${prefix}-rabbitmq`, port: 15672 },
        (base) => { return reconcileRabbitmqTopology(desired, { ...options, base, ...brokerOwnership(desired, rules, pruneShovels, context) }); });
    process.stdout.write(JSON.stringify({ brokerChanges: changed }));
} catch {
    process.stderr.write('Controller broker reconciliation failed\n');
    process.exitCode = 1;
}
