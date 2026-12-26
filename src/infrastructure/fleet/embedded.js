import { authorized } from './access.js';
import { validateCatalog } from '@yarkivaev/scada/control';
import { adapter } from './adapter.js';
import { unifiedKey } from './names.js';
import { ensure } from './guards.js';
import { reconcile } from './state.js';
import { store } from './store.js';
import { gateway, kube, quorum } from './transport.js';

export function fleetEnvironment(env) {
    return {
        CONTROL_ENDPOINTS: env.FLEET_ENDPOINTS, CONTROL_USERNAME: env.FLEET_USERNAME, CONTROL_PASSWORD: env.FLEET_PASSWORD,
        CONTROL_CA: '/fleet-tls/ca.crt', CONTROL_CERT: '/fleet-tls/tls.crt', CONTROL_KEY: '/fleet-tls/tls.key'
    };
}

// A stale revision during migration must never bring back either old controller.
export function embeddedAdapter(local) {
    return { ...local, inspect(desired, node) {
        const rows = desired.nodes[node];
        const control = rows.filter(row => { return row.key === unifiedKey; });
        ensure(control.length === 1 && !rows.some(row => {
            return /^scada-edge\/Deployment\/edge-(?:fleet-agent|control-controller|queue-controller)$/u.test(row.key);
        }), 'FleetMigrationRequired');
        validateCatalog(desired.catalog);
        return local.inspect(desired, node);
    } };
}

export function fleetTick(env, policy) {
    const credentials = fleetEnvironment(env);
    const call = gateway(credentials);
    const db = store(call);
    const local = embeddedAdapter(authorized(adapter(kube, quorum(credentials, call, policy), JSON.parse(env.FLEET_SCOPES ?? '[]'), policy.prefix), kube));
    return async () => { await reconcile(env.CONTROL_NODE_ID, db, local); };
}

export function startFleet(tick, interval = 10000) {
    let timer;
    let stopped = false;
    async function run() {
        try { await tick(); }
        catch (error) { process.stderr.write(`Fleet retry: ${error.code ?? error.name}\n`); }
        if (!stopped) { timer = setTimeout(run, interval); }
    }
    void run();
    return function stop() { stopped = true; clearTimeout(timer); };
}
