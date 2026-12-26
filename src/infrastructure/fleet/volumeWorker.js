import { isDeepStrictEqual } from 'node:util';

// Fixed commands only. Require Bash pipefail so a short read cannot produce a successful digest.
const common = `
export LC_ALL=C
unset TAR_OPTIONS
fingerprint() {
    tar -C "$1" --format=pax --sort=name --numeric-owner --sparse --acls --xattrs --xattrs-include='*' \\
        --pax-option=exthdr.name=%d/PaxHeaders/%f,delete=atime,delete=ctime -cf - . | sha256sum
}
test -d source
test -d backup
test -d target
special=$(find source ! -type f ! -type d ! -type l -print -quit)
test -z "$special"
`;

export const copy = `${common}
for dir in backup target; do
    first=$(find "$dir" -mindepth 1 -print -quit)
    test -z "$first"
done
size=$(du -sk --apparent-size source | cut -f1)
free=$(df -Pk source | awk 'END { print $4 }')
test "$free" -gt "$((size * 2 + 1048576))"
cp -a -- source/. backup/
sync -f backup
original=$(fingerprint source)
snapshot=$(fingerprint backup)
test "$original" = "$snapshot"
cp -a -- source/. target/
sync -f target
`;

export const verify = `${common}
original=$(fingerprint source)
snapshot=$(fingerprint backup)
destination=$(fingerprint target)
test "$original" = "$snapshot"
test "$original" = "$destination"
`;

function specFor(plan, checking) {
    const names = ['source', 'backup', 'target'];
    const volumes = names.map(name => {
        return { name, persistentVolumeClaim: { claimName: plan[name], readOnly: checking || name === 'source' } };
    });
    const volumeMounts = volumes.map(({ name, persistentVolumeClaim }) => {
        return { name, mountPath: `/data/${name}`, readOnly: persistentVolumeClaim.readOnly };
    });
    const command = ['/bin/bash', '-euo', 'pipefail', '-c', checking ? verify : copy];
    const securityContext = { runAsUser: 0, allowPrivilegeEscalation: false, readOnlyRootFilesystem: true,
        seccompProfile: { type: 'RuntimeDefault' },
        capabilities: { drop: ['ALL'], add: checking ? ['DAC_OVERRIDE'] : ['DAC_OVERRIDE', 'FOWNER', 'CHOWN', 'FSETID'] } };
    return { restartPolicy: 'Never', activeDeadlineSeconds: 21600, automountServiceAccountToken: false, volumes,
        imagePullSecrets: [{ name: 'gitlab-registry' }],
        containers: [{ name: 'transfer', image: plan.image, workingDir: '/data', command, volumeMounts, securityContext }] };
}

function sameVolumes(actual, expected) {
    return isDeepStrictEqual(actual.map(({ name, persistentVolumeClaim }) => {
        return { name, persistentVolumeClaim: { readOnly: false, ...persistentVolumeClaim } };
    }), expected);
}

function sameMounts(actual, expected) {
    return isDeepStrictEqual(actual.map(row => { return { readOnly: false, ...row }; }), expected);
}

function completed(pod, body, ticket) {
    const [worker] = pod.spec.containers;
    const [expected] = body.spec.containers;
    if (pod.metadata.annotations?.['scada.io/transfer'] !== ticket || pod.metadata.deletionTimestamp ||
        pod.spec.containers.length !== 1 || pod.spec.initContainers?.length || pod.spec.ephemeralContainers?.length ||
        worker.image !== expected.image || worker.workingDir !== expected.workingDir || worker.args?.length ||
        !isDeepStrictEqual(worker.command, expected.command) || !sameVolumes(pod.spec.volumes, body.spec.volumes) ||
        !sameMounts(worker.volumeMounts, expected.volumeMounts)) { throw new Error('Unexpected volume worker'); }
    const phase = pod.status?.phase;
    if (phase === 'Failed') { throw new Error('Offline transfer failed. Roll back before retrying with fresh PVCs'); }
    return phase === 'Succeeded';
}

export function inspectWorker(context, pods, ticket, checking) {
    const { plan, key, base } = context;
    const name = `fleet-${plan.id}-${checking ? 'verify' : 'copy'}`;
    const pod = pods.find(row => { return row.metadata.name === name; });
    const body = { kind: 'Pod', apiVersion: 'v1', metadata: { name, namespace: plan.namespace,
        annotations: { 'scada.io/transfer': ticket } }, spec: specFor(plan, checking) };
    if (!pod) { return { key, path: `${base}/pods`, method: 'POST', body }; }
    return completed(pod, body, ticket) ? null : { key, wait: true };
}
