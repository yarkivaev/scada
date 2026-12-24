#!/usr/bin/env node
import { startQueues } from '../infrastructure/management/queueRuntime.js';

try {
    const runtime = await startQueues(process.env);
    for (const signal of ['SIGINT', 'SIGTERM']) {
        process.once(signal, () => { void runtime.stop(); });
    }
} catch (error) {
    process.stderr.write(`queue controller startup: ${error.name}\n`);
    process.exitCode = 1;
}
