import classifyRecord from './classifyRecord.js';
import { installClassifyProxy } from './classifyProxy.js';

/**
 * Wires plant HTTP to the same classify-record the controller stores.
 *
 * Missing CLASSIFY_RECORD_URL leaves the server unchanged.
 *
 * @param {object} httpServer - Node HTTP server from plantServer
 * @param {object} env - process environment
 * @param {function} decide - application route selector
 * @returns {{stop: function}} poll handle
 *
 * @example
 *   attachClassify(ctx.plant.server, process.env)
 */
export default function attachClassify(httpServer, env, decide) {
    if (!env.CLASSIFY_RECORD_URL) { return { stop() { return false; } }; }
    if (!env.CLASSIFY_NODE_ID) { throw new Error('CLASSIFY_NODE_ID is required for classify API'); }
    const urls = JSON.parse(env.CLASSIFY_PLANT_URLS || '{}');
    const store = classifyRecord(env.CLASSIFY_RECORD_URL);
    const running = store.start(Number(env.CLASSIFY_POLL_MS || 2000));
    installClassifyProxy(httpServer, {
        decide(path) {
            const snap = store.snapshot();
            return decide(env.CLASSIFY_NODE_ID, snap.ready ? snap.value : null, urls, path);
        }
    }, urls);
    return running;
}
