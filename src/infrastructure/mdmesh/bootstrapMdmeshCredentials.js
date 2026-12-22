import { createHash, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';

export function mdmeshPasswordHash(input) {
    return createHash('sha1').update(`${createHash('md5').update(input).digest('hex').toUpperCase()}5YdSYHyg2U`).digest('hex');
}

function password() { return randomBytes(32).toString('base64url'); }

function connectionSecret(name, namespace, declared) {
    const admin = declared?.password || password();
    const api = password();
    const monitor = password();
    const values = {
        DB_USER: 'mdmesh', DB_PASSWORD: password(), HASH_SECRET: randomBytes(32).toString('hex'), JWT_SECRET: randomBytes(64).toString('hex'),
        ADMIN_PASSWORD: admin, ADMIN_PASSWORD_HASH: mdmeshPasswordHash(admin), ADMIN_RESET_TOKEN: randomBytes(20).toString('hex'),
        API_LOGIN: 'hmi-controller', API_PASSWORD: api, API_PASSWORD_HASH: mdmeshPasswordHash(api),
        MONITOR_LOGIN: 'hmi-monitor', MONITOR_PASSWORD: monitor, MONITOR_PASSWORD_HASH: mdmeshPasswordHash(monitor), CONTROL_TOKEN: password()
    };
    return { apiVersion: 'v1', kind: 'Secret', metadata: { name, namespace }, type: 'Opaque',
        data: Object.fromEntries(Object.entries(values).map(([key, value]) => { return [key, Buffer.from(value).toString('base64')]; })) };
}

function registrySecret(name, namespace, registryFile, policy) {
    if (!registryFile) { throw new Error('HMI bootstrap requires a dedicated read-only registry credential file'); }
    const config = JSON.parse(readFileSync(registryFile, 'utf8'));
    const token = new RegExp(policy.registryIdentityPattern, 'u');
    const entries = Object.entries(config.auths || {});
    if (!entries.length || entries.some(([repository, value]) => {
        return !policy.registryRepositories.includes(repository) || !token.test(Buffer.from(value.auth || '', 'base64').toString())
            || Object.keys(value).some((key) => { return key !== 'auth'; });
    })) { throw new Error('HMI registry credentials require project-scoped deploy tokens'); }
    const data = Buffer.from(JSON.stringify({ auths: Object.fromEntries(entries) })).toString('base64');
    return { apiVersion: 'v1', kind: 'Secret', metadata: { name, namespace }, type: 'kubernetes.io/dockerconfigjson',
        data: { '.dockerconfigjson': data } };
}

/** Initialize absent MDMesh and registry credentials without replacing existing passwords. */
export default function bootstrapMdmeshCredentials(plan, kube, policy, registryFile = process.env[policy.registryFileEnvironment]) {
    const { namespace, values } = plan;
    function apply(object) { kube(['apply', '--server-side', `--field-manager=${policy.fieldManager}`, '-f', '-'], JSON.stringify(object)); }
    function missing(name) { return !kube(['get', 'secret', name, '--ignore-not-found', '-o', 'name']).trim(); }
    apply({ apiVersion: 'v1', kind: 'Namespace', metadata: { name: namespace } });
    if (missing(values.secret)) { apply(connectionSecret(values.secret, namespace, values.admin)); }
    if (missing(values.pullSecret)) { apply(registrySecret(values.pullSecret, namespace, registryFile, policy)); }
    return { namespace, credentialSecret: values.secret };
}
