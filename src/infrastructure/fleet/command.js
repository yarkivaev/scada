import { adapter } from './adapter.js';
import { authorized } from './access.js';
import { bootstrap } from './bootstrap.js';
import { diff } from './diff.js';
import { startFleet } from './embedded.js';
import { reconcile, status } from './state.js';
import { store } from './store.js';
import { gateway, kube, quorum } from './transport.js';

function previewPolicy({ nodes }, node) {
    if (!Object.hasOwn(nodes, node)) { throw new Error('Unknown edge'); }
    const allow = nodes[node].map(({ key }) => {
        const [namespace, kind, name] = key.split('/');
        return { apiVersion: 'apps/v1', kind, metadata: { namespace, name }, create: false };
    });
    return { node, namespace: 'fleet-system', allow };
}

function check(args, acceptsNode) {
    const [verb, value, extra] = args;
    const count = args.length;
    if (verb === 'status' && (count === 1 || (count === 2 && value === '--watch'))) { return; }
    if (verb === 'agent' && count === 2 && value && acceptsNode(value)) { return; }
    if (['bootstrap', 'diff'].includes(verb) && count === 3 && value && extra) { return; }
    if (['apply', 'preview'].includes(verb) && count === 2 && value) { return; }
    if (verb === 'apply' && count === 3 && value && /^(?:initial|[a-f0-9]{64})$/u.test(extra)) { return; }
    if (verb === 'preview' && count === 4 && value && extra === '--policy' && args[3]) { return; }
    throw new Error('Usage: apply FILE [EXPECTED] | preview FILE [--policy NODE] | diff NODE FILE | status [--watch] | bootstrap NODE IMAGE | agent NODE');
}

async function snapshot(db) {
    const view = await db.read();
    return { revision: view.desired?.revision ?? null, active: view.owner ?? null, nodes: status(view) };
}

async function connected([verb, value, extra], env, { compile, policy }) {
    const call = gateway(env);
    const db = store(call);
    if (verb === 'apply') { return { accepted: true, revision: await db.publish(compile(value), extra) }; }
    if (verb === 'status') {
        if (!value) { return snapshot(db); }
        startFleet(async () => { process.stdout.write(`${JSON.stringify(await snapshot(db))}\n`); });
        return undefined;
    }
    const local = authorized(adapter(kube, quorum(env, call, policy), JSON.parse(env.FLEET_SCOPES ?? '[]'), policy.prefix), kube);
    startFleet(() => { return reconcile(value, db, local); });
    return undefined;
}

// Validation and offline operations precede all reads of cluster credentials.
export function fleetCommand(args, profile, env = process.env) {
    const { compile, file, acceptsNode } = profile;
    check(args, acceptsNode);
    const [verb, value, extra, node] = args;
    if (verb === 'diff') { return diff(compile(extra), value); }
    if (verb === 'bootstrap') { return bootstrap(compile(file), value, extra); }
    if (verb === 'preview') {
        const plan = compile(value);
        if (node) { return previewPolicy(plan, node); }
        const { revision, nodes, catalog } = plan;
        return { revision, nodes: Object.keys(nodes), catalogVersion: catalog.version };
    }
    return connected(args, env, profile);
}
