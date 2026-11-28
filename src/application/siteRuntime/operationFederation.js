import operationAmqp from '../../infrastructure/sync/operationAmqp.js';
import publishingOperations from '../sync/publishingOperations.js';

/** Start and stop confirmed publication of local operation writes. */
export default function operationFederation(url, { wrap = (operations) => { return operations; }, report } = {}) {
    const session = operationAmqp(url);
    return {
        publish: session.publish,
        wrap(operations) { return wrap(publishingOperations(operations, session.publish)); },
        start() {
            return report ? session.start().catch(report) : session.start();
        },
        stop() { return session.stop(); }
    };
}
