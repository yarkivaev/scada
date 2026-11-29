import { clientFromEnv } from './controlClient.js';
import controller from './controller.js';
import controlStore from './controlStore.js';

export default function controllerRuntime(env) {
    if (!env.CONTROL_NODE_ID) { throw new Error('CONTROL_NODE_ID required'); }
    const store = controlStore(clientFromEnv(env), env.CONTROL_PREFIX);
    const host = controller(store, env.CONTROL_NODE_ID, {
        clockSkewMs: Number(env.CONTROL_CLOCK_SKEW_MS ?? 5000),
        replacementDelayMs: Number(env.CONTROL_REPLACEMENT_DELAY_MS ?? 30000),
        onError(error) { process.stderr.write(`controller: ${error.name}\n`); }
    });
    for (const signal of ['SIGTERM', 'SIGINT']) { process.once(signal, () => { void host.stop(); }); }
}
