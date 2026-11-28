import { brokerManagement } from '../brokerSecurity.js';
import { brokerPolicy } from '../securityPolicy.js';
import { reconcileRabbitmqTopology } from '../../messaging/rabbitmq/reconcile.js';
import { brokerOwnership } from './brokerOwnership.js';
import { reconcileBrokerThroughController } from './reconcileBrokerThroughController.js';

/** Bind broker reconciliation to its declared management identity and classifier ownership. */
export default function configuredBrokerReconciliation(identity, classifierRules) {
    function management(base, security) {
        const broker = brokerPolicy(security);
        return broker ? brokerManagement(base, broker) : { base, ...identity };
    }
    return {
        reconcile(desired, base, security) {
            return reconcileRabbitmqTopology(desired, { ...management(base, security), ...brokerOwnership(desired, classifierRules) });
        },
        reconcileDeployment(plan, _kube, security, execute) {
            return reconcileBrokerThroughController(plan, management('', security), classifierRules, execute);
        }
    };
}
