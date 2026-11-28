import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import deploymentTemplate from '../deploy/deploymentTemplate.js';

function validatedArtifact(plan, device, artifact) {
    const target = plan.values.catalog.devices.find(({ id }) => { return id === device; })?.application?.apk;
    const filename = target && path.basename(new URL(target.url).pathname);
    if (!filename || !/^[a-z0-9-]+\.apk$/u.test(filename)) { throw new Error('HMI publishing requires a declared APK'); }
    if (createHash('sha256').update(readFileSync(artifact)).digest('hex') !== target.sha256) {
        throw new Error('HMI APK does not match its DSL SHA-256');
    }
    return { filename, sha256: target.sha256 };
}

/** Copy a pinned APK to a declared volume via a temporary Pod and verify before publication. */
export default function publishApk(plan, device, artifact, kube, policy) {
    const { filename, sha256 } = validatedArtifact(plan, device, artifact);
    const { podName: name } = policy;
    const { directory } = policy;
    if (!/^\/[a-z0-9-]+(?:\/[a-z0-9-]+)*$/u.test(directory)) { throw new TypeError('Invalid APK volume path'); }
    const pod = deploymentTemplate(policy.pod, { name, values: plan.values });
    kube(['create', '-f', '-'], JSON.stringify(pod));
    try {
        kube(['wait', '--for=condition=Ready', `pod/${name}`, '--timeout=120s']);
        kube(['cp', artifact, `${name}:/tmp/artifact.apk`]);
        return kube(['exec', name, '--', 'sh', '-ec',
            `printf '%s  /tmp/artifact.apk\\n' '${sha256}' | sha256sum -c -; mkdir -p ${directory}; cp /tmp/artifact.apk ${directory}/${filename}.tmp; chmod 644 ${directory}/${filename}.tmp; mv ${directory}/${filename}.tmp ${directory}/${filename}`]);
    } finally { kube(['delete', 'pod', name, '--wait=true', '--timeout=30s']); }
}
