import { dirname } from 'node:path/posix';
import configuredRuntimeCapabilities from './configuredRuntimeCapabilities.js';
import deploymentTemplate, { deploymentCondition } from './deploymentTemplate.js';
import verifyRuntimeCapabilities from './verifyRuntimeCapabilities.js';

function volumeMount(volume, target, readOnly = false) {
    return ['--mount', `type=volume,source=${volume},target=${target}${readOnly ? ',readonly' : ''}`];
}

function installBundle({ bundle, applicationRoot }, volume, execute, kube) {
    const { tokenSecret, image, url, sha256 } = bundle;
    const { name, key, header } = tokenSecret;
    const { data } = JSON.parse(kube(['get', `secret/${name}`, '-o', 'json']));
    if (!data?.[key]) { throw new Error('Runtime preflight requires the application bundle token Secret'); }
    execute('docker', ['run', '--rm', '--entrypoint', 'scada-install-app', ...volumeMount(volume, applicationRoot),
        '--env', 'SCADA_APP_BUNDLE_TOKEN', '--env', `SCADA_APP_BUNDLE_TOKEN_HEADER=${header}`, image, url, sha256, applicationRoot], {
        env: { ...process.env, SCADA_APP_BUNDLE_TOKEN: Buffer.from(data[key], 'base64').toString('utf8') },
        timeout: 120000, stdio: 'pipe'
    });
}

function bundleCandidates({ services, jvmRole }, runtime, { bundle, jvm, applicationRoot }, volume) {
    const candidates = Object.entries(services).map(([role, name]) => {
        const [entrypoint, ...args] = runtime.runtimeCommand('--service', name, ['--capabilities']);
        return { role, entrypoint, args, image: bundle.image,
            runArgs: [...volumeMount(volume, applicationRoot, true), '--workdir', applicationRoot] };
    });
    if (jvmRole) {
        const { profile, mountPath } = runtime.jvmRuntime;
        const [entrypoint, ...args] = runtime.jvmCommand();
        candidates.push({ role: jvmRole, image: jvm, entrypoint, args: [...args, '--capabilities'],
            runArgs: [...volumeMount(volume, dirname(mountPath), true), '--env', `SCADA_RUNTIME_PROFILE=${profile}`] });
    }
    return candidates;
}

/** Probe the application bundle when enabled, with the configured standalone images as fallback. */
export default function configuredBundleCapabilities(policy, runtime) {
    const legacy = configuredRuntimeCapabilities(policy);
    return function preflight(plan, execute, kube) {
        const artifact = runtime.runtimeArtifact(plan.context);
        if (!artifact) { legacy(plan, execute); return; }
        if (!deploymentCondition(policy.feature, plan)) { return; }
        if (policy.applicationBundle.jvmRole && !artifact.jvm) { throw new Error('SCADA_CORE_JVM_IMAGE is required for the runtime preflight'); }
        const volume = String(execute('docker', ['volume', 'create'], { encoding: 'utf8' })).trim();
        try {
            installBundle(artifact, volume, execute, kube);
            const candidates = bundleCandidates(policy.applicationBundle, runtime, artifact, volume);
            const protocol = deploymentTemplate(policy.applicationBundle.protocol ?? policy.selection.protocol, plan);
            verifyRuntimeCapabilities({ candidates, required: [protocol], match: policy.match,
                subject: policy.subject, mismatch: policy.mismatch }, execute);
        } finally {
            execute('docker', ['volume', 'rm', volume], { timeout: 30000, stdio: 'pipe' });
        }
    };
}
