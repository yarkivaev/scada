import { createHash } from 'node:crypto';

function account(value) {
    if (!value || typeof value.name !== 'string' || !value.name || value.name === 'guest'
        || typeof value.password !== 'string' || value.password.length < 16) {
        throw new TypeError('Broker credentials require a named non-guest identity and password of at least 16 characters');
    }
    return value;
}
/** Preserve encoded vhost/path while replacing, never concatenating, credentials. */
export function brokerUri(uri, credentials) {
    const target = new URL(uri);
    const { name, password } = account(credentials);
    if (!['amqp:', 'amqps:'].includes(target.protocol)) { throw new TypeError('Expected AMQP broker URI'); }
    target.username = encodeURIComponent(name);
    target.password = encodeURIComponent(password);
    return target.toString();
}
function user(credentials, tags) {
    const { name, password, password_hash: passwordHash } = account(credentials);
    // Stable public per-identity salt keeps pure desired-state rendering idempotent.
    // Production passwords must be random; callers may instead supply a precomputed RabbitMQ hash.
    const salt = createHash('sha256').update(name).digest().subarray(0, 4);
    const digest = createHash('sha256').update(salt).update(password).digest();
    return { name, 'password_hash': passwordHash || Buffer.concat([salt, digest]).toString('base64'),
        'hashing_algorithm': 'rabbit_password_hashing_sha256', tags };
}
function credential(uri, security) {
    const parsed = new URL(uri);
    const port = parsed.port || (parsed.protocol === 'amqps:' ? '5671' : '5672');
    if (['localhost', '127.0.0.1', '[::1]'].includes(parsed.hostname)) { return security.federation; }
    return security.peers?.[`${parsed.hostname}:${port}`];
}
function switchShovels(result, security) {
    for (const parameter of result.parameters || []) {
        const fields = [];
        if (parameter.component === 'shovel') { fields.push('src-uri', 'dest-uri'); }
        if (parameter.component === 'federation-upstream') { fields.push('uri'); }
        for (const field of fields) {
            const uri = new URL(parameter.value[field]);
            const credentials = credential(parameter.value[field], security);
            if (!credentials) { throw new TypeError(`Missing peer credentials for ${parameter.component} ${parameter.name || ''}`); }
            parameter.value[field] = brokerUri(uri, credentials);
        }
    }
}
/** Credentials enter memory from the deployment's encrypted source; never serialize this into a ConfigMap. */
// eslint-disable-next-line max-statements -- One staged transformation preserves the complete durable topology.
export function secureBrokerDefinitions(desired, security, { resources, messaging }) {
    if (!security) { return desired; }
    if (!['prepare', 'switch', 'retire'].includes(security.phase)) { throw new TypeError('Explicit broker migration phase required'); }
    const roles = ['runtime', 'federation', 'maintenance'];
    roles.forEach(role => { return account(security[role]); });
    if (new Set(roles.map(role => { return security[role].name; })).size !== roles.length) { throw new TypeError('Broker role identities must be distinct'); }
    const result = structuredClone(desired);
    const replaced = new Set(roles.map(role => { return security[role].name; }));
    if (security.phase === 'retire') { replaced.add('guest'); }
    result.users = (result.users || []).filter(row => { return !replaced.has(row.name); });
    result.permissions = (result.permissions || []).filter(row => { return !replaced.has(row.user); });
    for (const role of roles) {
        result.users.push(user(security[role], role === 'maintenance' ? ['policymaker'] : []));
        result.permissions.push({ user: security[role].name, vhost: '/', configure: resources, read: messaging, write: messaging });
    }
    if (security.phase !== 'prepare') { switchShovels(result, security); }
    return result;
}
/** Reconciliation must move to this identity before retiring guest's management access. */
export function brokerManagement(base, security) {
    const credentials = account(security.maintenance);
    return { base, vhost: '/', username: credentials.name, password: credentials.password };
}

/** Requires chart Secret-mount support; no shovel password may enter a ConfigMap. */
export function secureBrokerValues(values, security, permissions) {
    if (!security) { return values; }
    if (!security.definitionsSecret || !security.runtimeSecret) { throw new TypeError('Broker definitions Secret and runtime Secret required'); }
    return { ...values, definitions: secureBrokerDefinitions(values.definitions, security, permissions), definitionsSecret: security.definitionsSecret,
        podAnnotations: { ...values.podAnnotations, 'scada/broker-security-phase': security.phase },
        ...(security.phase !== 'prepare' && { runtimeSecret: security.runtimeSecret }),
        extraConfig: { ...values.extraConfig, ...(security.phase === 'retire' && {
            'mqtt.allow_anonymous': 'false', 'loopback_users.guest': 'true'
        }) } };
}
export function brokerClientEnvironment(security) {
    if (!security?.runtimeSecret) { throw new TypeError('Broker runtime Secret required'); }
    return Object.fromEntries(['AMQP_URL', 'MQTT_URL', 'MQTT_USERNAME', 'MQTT_PASSWORD', 'STOMP_LOGIN', 'STOMP_PASSCODE'].map(name => {
        return [name, { valueFrom: { secretKeyRef: { name: security.runtimeSecret, key: name } } }];
    }));
}
