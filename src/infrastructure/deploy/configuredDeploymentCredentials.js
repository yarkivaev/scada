import { randomBytes } from 'node:crypto';
import deploymentTemplate from './deploymentTemplate.js';

function sourceReader(execute, policy) {
    const options = { encoding: 'utf8', timeout: 30000 };
    const source = ['--context', policy.context, '--namespace', policy.namespace];
    const deployment = JSON.parse(execute('kubectl', [...source, '--request-timeout=20s', 'get', policy.workload, '-o', 'json'], options));
    const { env } = deployment.spec.template.spec.containers[policy.container];
    return function credentials() {
        return Object.fromEntries(policy.keys.map((name) => {
            const field = env.find((item) => { return item.name === name; });
            if (field?.value !== undefined) { return [name, field.value]; }
            if (!field?.valueFrom?.secretKeyRef) { throw new Error(deploymentTemplate(policy.missingKey, { name })); }
            const ref = field.valueFrom.secretKeyRef;
            const secret = JSON.parse(execute('kubectl', [...source, 'get', `secret/${ref.name}`, '-o', 'json'], options));
            return [name, Buffer.from(secret.data[ref.key], 'base64').toString('utf8')];
        }));
    };
}

/** Copy declared workload credentials and initialize absent database credentials. */
export default function configuredDeploymentCredentials(policy) {
    return function prepare(execute, settings, cluster = policy.defaultTarget) {
        const { namespace, fieldManager } = policy;
        const postgres = settings[policy.databaseSetting];
        const runtime = settings[policy.runtimeSetting];
        const read = sourceReader(execute, policy.source);
        function kube(args, input) {
            return execute('kubectl', ['--context', cluster, '--namespace', namespace, '--request-timeout=20s', ...args],
                { input, encoding: 'utf8', stdio: ['pipe', 'pipe', 'inherit'], timeout: 30000 });
        }
        function create(name, stringData) {
            const object = { apiVersion: 'v1', kind: 'Secret', metadata: { name, namespace }, type: 'Opaque', stringData };
            kube(['apply', '--server-side', `--field-manager=${fieldManager}`, '-f', '-'], JSON.stringify(object));
        }
        const raw = kube(['get', `secret/${postgres}`, '--ignore-not-found', '-o', 'json']).trim();
        const credentials = read();
        if (!raw) {
            const password = randomBytes(24).toString('hex');
            create(postgres, deploymentTemplate(policy.database, { password }));
        }
        create(runtime, credentials);
        return { postgres, runtime };
    };
}
