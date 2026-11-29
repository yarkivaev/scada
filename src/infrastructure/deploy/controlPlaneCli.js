import { writeSync } from 'node:fs';
import { clientFromEnv, controlStore, publishCatalog } from '../../application/control/index.js';
import publishControlCatalog from '../../application/control/publishControlCatalog.js';
import readDeploymentDocument from '../../application/deploy/readDeploymentDocument.js';

/** Render or publish the configured control catalog from a deployment document. */
export default async function controlPlaneCli(planFor, { defaultTarget, defaultFile }, argv = process.argv.slice(2), env = process.env) {
    const [operation = 'plan', target = defaultTarget, file = defaultFile] = argv;
    if (!['plan', 'catalog', 'publish'].includes(operation)) { throw new TypeError('Expected plan, catalog or publish'); }
    const plan = planFor(target, readDeploymentDocument(file));
    let result = operation === 'catalog' ? plan.catalog : plan;
    if (operation === 'publish') {
        const store = controlStore(clientFromEnv(env), env.CONTROL_PREFIX ?? plan.values.prefix);
        result = await publishControlCatalog(plan, store, publishCatalog);
    }
    writeSync(1, `${JSON.stringify(result, null, 2)}\n`);
}
