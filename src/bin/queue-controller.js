#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import queueControl from '../application/control/queueControl.js';
import periodicReconciliation from '../application/control/periodicReconciliation.js';
import { queueServer } from '../infrastructure/management/queueTransport.js';

async function start(env) {
    const settings = JSON.parse(readFileSync(env.QUEUE_CONTROL_SETTINGS, 'utf8'));
    const acl = JSON.parse(readFileSync(env.QUEUE_CONTROL_ACL, 'utf8'));
    const tls = { cert: readFileSync(env.QUEUE_CONTROL_CERT), key: readFileSync(env.QUEUE_CONTROL_KEY), ca: readFileSync(env.QUEUE_CONTROL_CA) };
    const runtime = queueControl(settings, { env });
    const listener = await queueServer(runtime.execute, { host: '0.0.0.0', port: Number(env.QUEUE_CONTROL_PORT ?? 9443), tls, acl, metrics: runtime.metrics });
    const loop = periodicReconciliation(runtime.tick, {
        intervalMs: 30000, onError(error) { process.stderr.write(`queue controller: ${error.name}\n`); }
    });
    for (const signal of ['SIGINT', 'SIGTERM']) {
        process.once(signal, () => { void Promise.all([loop.stop(), listener.stop()]); });
    }
}

try { await start(process.env); } catch (error) {
    process.stderr.write(`queue controller startup: ${error.name}\n`);
    process.exitCode = 1;
}
