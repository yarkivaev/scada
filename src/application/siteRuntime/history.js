import { historyProtocol } from '../../infrastructure/persistence/pg/history.js';
import { historyReplicaProtocol } from '../../infrastructure/persistence/pg/historyReplicaOutbox.js';

/** Collect history capabilities before reading runtime settings or opening connections. */
export function historyCapabilities(role, requiredProtocol = historyProtocol) {
    const historyProtocols = historyProtocol === requiredProtocol ? [requiredProtocol] : [];
    if (role === 'site' && historyReplicaProtocol) { historyProtocols.push(historyReplicaProtocol); }
    return { role, historyProtocols };
}

export function capabilityExit(role, requiredProtocol, argv = process.argv) {
    if (argv.includes('--capabilities')) {
        process.stdout.write(`${JSON.stringify(historyCapabilities(role, requiredProtocol))}\n`);
        process.exit(0);
    }
}

/** Validate local history settings and mutually exclusive raw receivers. */
export function historySettings(env, requiredProtocol = historyProtocol, { defaultDays = 30, maxDays = 365 } = {}) {
    if (env.LOCAL_HISTORY_ENABLED === undefined || env.LOCAL_HISTORY_ENABLED === 'false') { return null; }
    if (env.LOCAL_HISTORY_ENABLED !== 'true') { throw new Error('LOCAL_HISTORY_ENABLED must be true or false'); }
    if (historyProtocol !== requiredProtocol) { throw new Error('Matching Core history protocol required'); }
    const retentionDays = Number(env.HISTORY_RETENTION_DAYS ?? defaultDays);
    if (!Number.isSafeInteger(retentionDays) || retentionDays < 1 || retentionDays > maxDays) {
        throw new Error('Invalid local history retention');
    }
    if (env.HISTORY_AMQP_ENABLED === 'true') { throw new Error('ClickHouse history cannot run a second raw PostgreSQL receiver'); }
    const transition = env.HISTORY_CLASSIFIER_TRANSITION;
    return { retentionDays, ...(transition === undefined ? {} : { classifierTransition: JSON.parse(transition) }) };
}
