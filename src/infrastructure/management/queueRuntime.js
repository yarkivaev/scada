import { readFileSync } from 'node:fs';
import queueControl from '../../application/control/queueControl.js';
import periodicReconciliation from '../../application/control/periodicReconciliation.js';
import { queueServer } from './queueTransport.js';

export async function startQueues(env, { settings, metrics = () => { return ''; }, observe = (run) => { return run; } } = {}) {
    const config = settings ?? JSON.parse(readFileSync(env.QUEUE_CONTROL_SETTINGS, 'utf8'));
    const acl = JSON.parse(readFileSync(env.QUEUE_CONTROL_ACL, 'utf8'));
    const tls = { cert: readFileSync(env.QUEUE_CONTROL_CERT), key: readFileSync(env.QUEUE_CONTROL_KEY), ca: readFileSync(env.QUEUE_CONTROL_CA) };
    const runtime = queueControl(config, { env });
    const listener = await queueServer(runtime.execute, {
        host: '0.0.0.0', port: Number(env.QUEUE_CONTROL_PORT ?? 9443), tls, acl,
        metrics() { return runtime.metrics() + metrics(); }
    });
    const loop = periodicReconciliation(observe(runtime.tick), {
        intervalMs: 30000, onError(error) { process.stderr.write(`queue controller: ${error.name}\n`); }
    });
    return { stop() { return Promise.all([loop.stop(), listener.stop()]); } };
}
