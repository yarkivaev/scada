import operationAmqp from '../../infrastructure/sync/operationAmqp.js';
import publishingOperations from '../sync/publishingOperations.js';

/** Start and stop confirmed publication of local operations. Set predeclared to true if scada.operations is managed externally. */
export default function operationFederation(url, { wrap = (operations) => { return operations; }, report, predeclared = false } = {}) {
    const session = operationAmqp(url, { predeclared });
    return {
        publish: session.publish,
        wrap(operations) { return wrap(publishingOperations(operations, session.publish)); },
        start() {
            return report ? session.start().catch(report) : session.start();
        },
        stop() { return session.stop(); }
    };
}
