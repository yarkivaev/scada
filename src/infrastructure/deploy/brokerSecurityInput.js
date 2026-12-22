import { readFileSync, statSync } from 'node:fs';
import { databaseSecurity } from './databaseSecurity.js';
import { brokerPolicy } from './securityPolicy.js';

/** Deployment supplies an ephemeral 0600 file decrypted from its existing secret store. */
export default function brokerSecurityInput(path) {
    if (!path) { return undefined; }
    try {
        const metadata = statSync(path);
        // eslint-disable-next-line no-bitwise -- Inspect POSIX group/other permission bits.
        if (!metadata.isFile() || (metadata.mode & 0o077)) { throw new Error(); }
        const security = JSON.parse(readFileSync(path, 'utf8'));
        if (!security || typeof security !== 'object' || Array.isArray(security)) { throw new Error(); }
        brokerPolicy(security);
        return security;
    } catch {
        // Never allow JSON parser diagnostics to echo a secret fragment.
        throw new TypeError('Broker security input must be a valid protected 0600 JSON file');
    }
}

const phases = { prepare: 1, switch: 2, retire: 3 };
function captured(execute, { cluster, namespace }, args) {
    try {
        return String(execute('kubectl', ['--context', cluster, '--namespace', namespace, ...args],
            { encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] }) || '').trim();
    } catch { throw new Error('Cannot verify persisted broker controller state'); }
}
function namedBrokerUsers(users, ignorePattern) {
    return users.split('\n').map(row => { return row.trim().split(/\s+/u)[0]; }).filter(name => { return name && name !== 'guest' && !ignorePattern?.test(name); });
}
function livePhase(state) {
    const annotations = { ...state.metadata?.annotations, ...state.spec?.template?.metadata?.annotations };
    const recorded = Object.entries(annotations).filter(([name]) => { return name.includes('broker-security-phase'); });
    const volumes = state.spec?.template?.spec?.volumes || [];
    const mounts = (state.spec?.template?.spec?.containers || []).flatMap(row => { return row.volumeMounts || []; });
    const definitions = new Set(mounts.filter(row => { return row.mountPath?.endsWith('/definitions.json'); }).map(row => { return row.name; }));
    const mounted = volumes.some(row => { return row.secret && (definitions.has(row.name) || row.name.includes('definitions')); });
    return Math.max(mounted ? 1 : 0, ...recorded.map(([, phase]) => { return phases[phase] || 0; }));
}
function verifyLiveDatabase(state, canonical) {
    const verified = (state.spec?.template?.spec?.containers || []).filter((container) => {
        return (container.env || []).some((field) => { return field.name === 'SUPERVISOR_MIGRATIONS' && field.value === 'verify'; });
    });
    for (const container of verified) {
        const env = Object.fromEntries((container.env || []).map((field) => { return [field.name,field]; }));
        const reference = env.POSTGRES_URL?.valueFrom?.secretKeyRef;
        if (!canonical || !reference || reference.name !== canonical.runtimeSecret || reference.key !== canonical.runtimeKey) {
            throw new Error('Persisted database verification policy missing or mismatched');
        }
    }
}

/** Private reads precede every deploy mutation; render remains strictly offline. */
// eslint-disable-next-line max-statements -- Resolve persisted credentials and reject downgrade before the first deployment write.
export function readDeployedBrokerSecurity(action, target, execute, explicit) {
    if (action === 'render') { brokerPolicy(explicit); return explicit; }
    const { controllerSecret, brokerWorkload, applicationWorkload, ignoreUserPrefix, repairMessage } = target;
    try {
        const raw = captured(execute, target, ['get', controllerSecret, '--ignore-not-found', '-o', 'json']);
        const controller = raw ? JSON.parse(Buffer.from(JSON.parse(raw).data['security.json'], 'base64').toString('utf8')) : undefined;
        const workload = captured(execute, target, ['get', brokerWorkload, '--ignore-not-found', '-o', 'json']);
        const state = workload ? JSON.parse(workload) : {};
        const persisted = livePhase(state);
        const security = explicit || controller;
        const broker = brokerPolicy(security);
        const previousBroker = brokerPolicy(controller);
        const previousDatabase = databaseSecurity(controller);
        const application = captured(execute, target, ['get', applicationWorkload, '--ignore-not-found', '-o', 'json']);
        verifyLiveDatabase(application ? JSON.parse(application) : {}, previousDatabase);
        if (previousDatabase && JSON.stringify(previousDatabase) !== JSON.stringify(databaseSecurity(security))) { throw new Error(); }
        if (!previousBroker && persisted) { throw new Error(); }
        const minimum = Math.max(persisted, phases[previousBroker?.phase] || 0);
        if (minimum && !broker) { throw new Error(); }
        if (!previousBroker && workload) {
            const users = captured(execute, target, ['exec', brokerWorkload, '--', 'rabbitmqctl', '-s', 'list_users']);
            if (namedBrokerUsers(users, ignoreUserPrefix).length) { throw new Error(); }
        }
        if (broker && phases[broker.phase] < minimum) { throw new Error(); }
        return security;
    } catch {
        // Captured stdout/stderr, parser errors and decoded JSON must never escape.
        throw new Error(repairMessage ?? 'Broker controller Secret missing, invalid, or migration phase would downgrade');
    }
}
