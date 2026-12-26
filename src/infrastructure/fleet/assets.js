import { ensure, keys, label, lookup, patchFor, scoped, subset } from './guards.js';
import { change, ready } from './patch.js';
import { workload } from './resources.js';

const apps = ['Deployment', 'StatefulSet', 'DaemonSet'];
const base = ['namespace', 'kind', 'name'];
const owner = 'scada.io/fleet';

export function validateAsset(plan) {
    const { namespace, kind, name, image, resources, port, data } = plan;
    ensure(namespace === 'scada-edge' && label(name) && name.startsWith('fleet-') && name.length <= 40);
    if (apps.includes(kind)) {
        keys(plan, [...base, 'image', 'resources', 'entrypoint']);
        ensure(plan.entrypoint === undefined || (typeof plan.entrypoint === 'string' &&
            /^(?:probe|bin\/[a-z][a-z0-9-]+\.js)$/u.test(plan.entrypoint)));
        scoped({ namespace, id: name, image });
        workload([`${namespace}/${kind}/${name}`, { main: image, $resources: { main: resources ?? {} } }]);
    } else if (kind === 'Service') {
        keys(plan, [...base, 'port']);
        ensure(Number.isInteger(port) && port > 0 && port <= 65535);
    } else {
        keys(plan, [...base, 'data']);
        ensure(kind === 'ConfigMap' && data && !Array.isArray(data) && typeof data === 'object' &&
            Object.entries(data).every(([key, value]) => { return /^[\w.-]+$/u.test(key) && typeof value === 'string'; }));
    }
    return plan;
}

export function assetRules({ namespace, kind, name }) {
    const scope = { apiGroups: [apps.includes(kind) ? 'apps' : ''], resources: [`${kind.toLowerCase()}s`] };
    return [{ namespace, rules: [{ ...scope, resourceNames: [name], verbs: ['get', 'patch'] }, { ...scope, verbs: ['create'] }] }];
}

function podSpec(image, resources, entrypoint) {
    const securityContext = { runAsNonRoot: true, runAsUser: 1000, allowPrivilegeEscalation: false,
        readOnlyRootFilesystem: true, capabilities: { drop: ['ALL'] }, seccompProfile: { type: 'RuntimeDefault' } };
    const pod = { automountServiceAccountToken: false, imagePullSecrets: [{ name: 'gitlab-registry' }],
        containers: [{ name: 'main', image, securityContext, ...(resources && { resources }) }] };
    if (entrypoint === 'probe') {
        pod.containers[0].command = ['node', '-e', 'setInterval(() => {}, 60000)'];
        pod.containers[0].readinessProbe = { exec: { command: ['node', '-e', 'process.exit(0)'] }, initialDelaySeconds: 15 };
    } else if (entrypoint) { pod.containers[0].command = ['node', entrypoint]; }
    return pod;
}

function manifest({ namespace, kind, name, image, resources, port, data, entrypoint }) {
    const labels = { [owner]: name };
    const metadata = { name, namespace, labels };
    if (kind === 'ConfigMap') { return { apiVersion: 'v1', kind, metadata, data }; }
    if (kind === 'Service') {
        return { apiVersion: 'v1', kind, metadata, spec: { selector: labels, ports: [{ port, targetPort: port, protocol: 'TCP' }] } };
    }
    const pod = podSpec(image, resources, entrypoint);
    const spec = { selector: { matchLabels: labels }, template: { metadata: { labels }, spec: pod } };
    if (kind !== 'DaemonSet') { spec.replicas = 1; }
    if (kind === 'StatefulSet') { spec.serviceName = name; }
    return { apiVersion: 'apps/v1', kind, metadata, spec };
}

function updates(live, body, key) {
    const patch = patchFor(live);
    if (apps.includes(body.kind)) {
        const { image, resources, ...fixed } = body.spec.template.spec.containers[0];
        body.spec.template.spec.containers = [fixed];
        ensure(subset(live.spec, body.spec), 'UnexpectedPodTemplate');
        return change(live, { key, images: { main: image }, resources: { main: resources } });
    }
    if (body.kind === 'ConfigMap') {
        if (JSON.stringify(Object.entries(live.data ?? {}).sort()) !== JSON.stringify(Object.entries(body.data).sort())) {
            patch.push({ op: 'add', path: '/data', value: body.data });
        }
    } else {
        ensure(live.spec.type === 'ClusterIP' && subset(live.spec.selector, body.spec.selector), 'UnexpectedService');
        if (!subset(live.spec.ports, body.spec.ports)) { patch.push({ op: 'replace', path: '/spec/ports', value: body.spec.ports }); }
    }
    return patch.length > 1 ? patch : null;
}

export async function inspectAsset(request, plan) {
    const body = manifest(validateAsset(plan));
    const { namespace, kind, name } = plan;
    const key = `${namespace}/${kind}/${name}`;
    const api = apps.includes(kind) ? '/apis/apps/v1' : '/api/v1';
    const path = `${api}/namespaces/${namespace}/${kind.toLowerCase()}s`;
    const live = await lookup(request, `${path}/${name}`);
    if (!live) { return { key, path, method: 'POST', body }; }
    ensure(live.metadata.labels?.[owner] === name && !live.metadata.ownerReferences?.length, 'OwnershipConflict');
    const patch = updates(live, body, key);
    if (patch) { return { key, path: `${path}/${name}`, method: 'PATCH', body: patch }; }
    return apps.includes(kind) && !ready(live) ? { key, wait: true } : null;
}
