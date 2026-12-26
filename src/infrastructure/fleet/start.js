import { createServer } from 'node:http';
import { fleetTick, startFleet } from './embedded.js';

import { policy } from './policy.js';

const tick = fleetTick(process.env, policy);
let lastContact = -Infinity;
async function ready() {
    if (performance.now() - lastContact > 60000) { return false; }
    if (process.env.EDGE_SCHEDULER_ENABLED === 'false') { return true; }
    try {
        const response = await fetch('http://127.0.0.1:8091/record', { signal: AbortSignal.timeout(1500) });
        await response.body?.cancel();
        return response.ok;
    } catch { return false; }
}

// Start the listener only after Core has bound its authenticated queue API.
await import('file:///opt/scada/src/bin/edge-controller.js');
if (!process.exitCode) {
    const probe = createServer(async (request, response) => {
        const ok = request.url === '/ready' && await ready();
        response.writeHead(ok ? 200 : 503).end();
    });
    probe.listen(8093, '0.0.0.0');
    const stop = startFleet(async () => {
        await tick();
        lastContact = performance.now();
    });
    for (const signal of ['SIGTERM', 'SIGINT']) {
        process.once(signal, () => { stop(); probe.close(); });
    }
}
