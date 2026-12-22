const volumeName = 'scada-application';
const installerName = 'install-scada-application';
const installPath = '/opt/scada/app';
const installUser = 1000;
const pinnedImage = /^[a-z0-9][a-z0-9_.:/-]*(?::[a-zA-Z0-9_.-]+)?@sha256:[a-f0-9]{64}$/u;
const dnsName = /^[a-z0-9](?:[a-z0-9.-]*[a-z0-9])?$/u;

/** Validate a complete immutable installation input before building a release. */
export function applicationBundle({ image, url, sha256, tokenSecret }) {
    const source = URL.canParse(url) ? new URL(url) : null;
    if (!source || source.protocol !== 'https:' || source.username || source.password || source.search || source.hash) {
        throw new TypeError('Application bundle requires an HTTPS URL without embedded credentials, query or fragment');
    }
    if (!/^[a-f0-9]{64}$/u.test(sha256)) { throw new TypeError('Application bundle requires a SHA-256 digest'); }
    if (!pinnedImage.test(image)) { throw new TypeError('Application bundle installer requires a digest-pinned image'); }
    if (tokenSecret && (!dnsName.test(tokenSecret.name) || tokenSecret.name.length > 253
        || !/^[a-zA-Z0-9._-]+$/u.test(tokenSecret.key ?? '') || !['Authorization', 'Deploy-Token'].includes(tokenSecret.header))) {
        throw new TypeError('Application bundle token requires a Secret name, key and supported HTTP header');
    }
    return { image, url, sha256, tokenSecret };
}

function installer(bundle) {
    const { image, url, sha256, tokenSecret } = bundle;
    return {
        name: installerName, image, imagePullPolicy: 'IfNotPresent',
        command: ['scada-install-app'], args: [url, sha256, installPath],
        ...(tokenSecret && { env: [
            { name: 'SCADA_APP_BUNDLE_TOKEN', valueFrom: { secretKeyRef: { name: tokenSecret.name, key: tokenSecret.key } } },
            { name: 'SCADA_APP_BUNDLE_TOKEN_HEADER', value: tokenSecret.header }
        ] }),
        securityContext: { runAsNonRoot: true, runAsUser: installUser, runAsGroup: installUser, allowPrivilegeEscalation: false,
            capabilities: { drop: ['ALL'] } },
        volumeMounts: [{ name: volumeName, mountPath: installPath }]
    };
}

function projectContainer(container, { image, mountPath = installPath, subPath, env = [], volumeMounts, ...runtime }) {
    if (!pinnedImage.test(image)) { throw new TypeError('Application runtime requires a digest-pinned image'); }
    const mounts = volumeMounts ?? container.volumeMounts ?? [];
    if (mounts.some((mount) => { return mount.name === volumeName || mount.mountPath === mountPath; })) {
        throw new Error('Application bundle mount conflicts with a container volume');
    }
    return { ...container, ...runtime, image, env: [...(container.env ?? []), ...env],
        volumeMounts: [...mounts, { name: volumeName, mountPath, ...(subPath && { subPath }), readOnly: true }] };
}

/** Mount one verified application bundle into the explicitly selected containers in a Pod spec. */
export function projectApplicationBundle(pod, bundle, select) {
    let selected = false;
    const containers = pod.containers.map((container) => {
        const runtime = select(container);
        if (!runtime) { return container; }
        selected = true;
        return projectContainer(container, runtime);
    });
    if (!selected) { return pod; }
    const { volumes = [], initContainers = [], securityContext = {} } = pod;
    if (volumes.some(({ name }) => { return name === volumeName; }) || initContainers.some(({ name }) => { return name === installerName; })) {
        throw new Error('Application bundle conflicts with existing Pod setup');
    }
    return { ...pod, containers, initContainers: [installer(bundle), ...initContainers],
        volumes: [...volumes, { name: volumeName, emptyDir: {} }],
        securityContext: { fsGroup: installUser, fsGroupChangePolicy: 'OnRootMismatch', ...securityContext } };
}
