#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { edgeController } from '../application/control/edgeController.js';
import { startQueues } from '../infrastructure/management/queueRuntime.js';
import { prepareCatalog } from '../infrastructure/deploy/highAvailability/managedCatalog.js';

try {
    const settings = JSON.parse(readFileSync(process.env.QUEUE_CONTROL_SETTINGS, 'utf8'));
    const runtime = await edgeController(process.env, settings, { queues: startQueues, scheduler: prepareCatalog });
    for (const signal of ['SIGINT', 'SIGTERM']) {
        process.once(signal, () => { void runtime.stop(); });
    }
} catch (error) {
    process.stderr.write(`edge controller startup: ${error.name}\n`);
    process.exitCode = 1;
}
